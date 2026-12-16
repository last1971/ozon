import { logRepeated } from '../helpers/log-repeated';
import { setJobActivity } from '../job/job.execution';
import { IJobContext } from '../interfaces/i.job.context';
import { notifyPricingInputs } from '../helpers/price/pricing-inputs-changed';
import { pricingFailureKind } from '../helpers/price/pricing-error';
import { calculatePriceBatch } from '../helpers/price/calculate-price-batch';
import { jobCheckpoint } from '../job/job.checkpoint';
import { productLossPriceFields } from '../helpers/price/marketplace.loss.input';
import { calculateMarketplaceLossCosts } from '../helpers/price/marketplace.loss.costs';
import { priceUpdateQueue, PricingSnapshot } from '../helpers/price/price-update.queue';
import { completePricePercents } from '../helpers/price/price.percents';
import { ozonReturnPriceFields } from '../helpers/price/ozon.return.perc';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { IGood } from '../interfaces/IGood';
import { IPriceable } from '../interfaces/i.priceable';
import { IAvitoGoodStore } from '../interfaces/i.avito.good.store';
import { GoodDto } from '../good/dto/good.dto';
import { FIREBIRD } from '../firebird/firebird.module';
import { FirebirdPool, FirebirdTransaction } from 'ts-firebird';
import { GoodPriceDto } from '../good/dto/good.price.dto';
import { GoodPercentDto } from '../good/dto/good.percent.dto';
import {
    calculatePrice,
    getPieces,
    goodCode,
    goodQuantityCoeff,
    isMarkCodesEnabled,
    TierThresholdsDto,
} from '../helpers';
import { PricesContextDto } from '../helpers/dto/prices.context.dto';
import { IPriceUpdateable } from '../interfaces/i.price.updateable';
import { UpdatePriceDto } from '../price/dto/update.price.dto';
import { ConfigService } from '@nestjs/config';
import { GoodWbDto } from '../good/dto/good.wb.dto';
import { GoodAvitoDto } from '../good/dto/good.avito.dto';
import { GoodServiceEnum } from '../good/good.service.enum';
import { chunk, find, flatten, snakeCase, toUpper } from 'lodash';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { DateTime } from 'luxon';
import { WbCardDto } from '../wb.card/dto/wb.card.dto';
import { Cache } from '@nestjs/cache-manager';
import { WbCommissionDto } from '../wb.card/dto/wb.commission.dto';
import { WithTransactions } from '../helpers/mixin/transaction.mixin';
import { PriceCalculationHelper } from '../helpers/price/price.calculation.helper';
import { PriceSkip, PriceUpdateReport } from '../price/price-update.report';

@Injectable()
export class Trade2006GoodService extends WithTransactions(class {}) implements IGood, IAvitoGoodStore {
    private storageTable: string;
    private readonly logger = new Logger(Trade2006GoodService.name);
    /**
     * Тик checkCounts ещё идёт. Чтение GOODSCOUNTCHANGE ждёт чужую длинную транзакцию
     * (недельный прогон начислений), за это время встают следующие минутные тики,
     * просыпаются разом, читают один набор флагов и кидают одно событие дважды.
     */
    private countsRunning = false;
    constructor(
        @Inject(FIREBIRD) private pool: FirebirdPool,
        private configService: ConfigService,
        private eventEmitter: EventEmitter2,
        private cacheManager: Cache,
        private priceCalculationHelper: PriceCalculationHelper,
    ) {
        super();
        this.storageTable = configService.get<string>('STORAGE_TYPE', 'SHOPSKLAD').toUpperCase();
    }

    async getTransaction(): Promise<FirebirdTransaction> {
        return this.pool.getTransaction();
    }

    async in(codes: string[], t: FirebirdTransaction = null): Promise<GoodDto[]> {
        if (codes.length === 0) return [];
        const transaction = t ?? (await this.pool.getTransaction());
        const response: any[] = await transaction.query(
            `
            SELECT
                GOODS.GOODSCODE,
                ${this.storageTable}.QUAN,
                (
                    SELECT SUM(QUANSHOP) + SUM(QUANSKLAD)
                    FROM RESERVEDPOS
                    WHERE GOODS.GOODSCODE = RESERVEDPOS.GOODSCODE
                ) AS RES,
                NAME.NAME AS NAME
            FROM GOODS
                JOIN ${this.storageTable} ON GOODS.GOODSCODE = ${this.storageTable}.GOODSCODE
                JOIN NAME ON GOODS.NAMECODE = NAME.NAMECODE
            WHERE GOODS.GOODSCODE IN (${codes.map(() => '?').join(',')})
            `,
            codes,
            !t,
        );
        return response.map(
            (item): GoodDto => ({ code: item.GOODSCODE, quantity: item.QUAN, reserve: item.RES, name: item.NAME }),
        );
    }

    async prices(codes: string[], t: FirebirdTransaction = null): Promise<GoodPriceDto[]> {
        if (codes.length === 0) return [];

        return this.withTransaction(async (transaction) => {
            const allResults: GoodPriceDto[] = [];
            const batchSize = 50; // Как в resetAvailablePrice
            const inCode = this.storageTable === 'SHOPSKLAD' ? 'shopincode' : 'skladincode';

            // Разбиваем на батчи
            for (let i = 0; i < codes.length; i += batchSize) {
                const batch = codes.slice(i, i + batchSize);
                const placeholders = batch.map(() => '?').join(',');

                const response: any[] = await transaction.query(
                    `SELECT
                        g.goodscode,
                        n.name,
                        s.quan - COALESCE(r.res, 0) AS free_stock,
                        (
                            SELECT SUM(t.ost * t.price) / NULLIF(SUM(t.ost), 0)
                            FROM (
                                SELECT pm.price,
                                    pm.quan - COALESCE((SELECT SUM(f.quan) FROM fifo_t f WHERE f.pr_meta_in_id = pm.id), 0) AS ost
                                FROM pr_meta pm
                                WHERE pm.goodscode = g.goodscode AND pm.price > 0
                                    AND pm.${inCode} IS NOT NULL
                                    AND COALESCE((SELECT SUM(f.quan) FROM fifo_t f WHERE f.pr_meta_in_id = pm.id), 0) < pm.quan
                            ) t
                        ) AS remaining_price,
                        (SELECT SUM(pm2.price * pm2.quan) / NULLIF(SUM(pm2.quan), 0)
                            FROM pr_meta pm2
                            WHERE pm2.goodscode = g.goodscode AND pm2.${inCode} IS NOT NULL
                                AND pm2.quan > 0 AND pm2.price > 0) AS receipts_price
                    FROM goods g
                    JOIN name n ON g.namecode = n.namecode
                    LEFT JOIN ${this.storageTable} s ON s.goodscode = g.goodscode
                    LEFT JOIN (
                        SELECT goodscode, SUM(QUANSHOP) + SUM(QUANSKLAD) AS res
                        FROM RESERVEDPOS
                        GROUP BY goodscode
                    ) r ON r.goodscode = g.goodscode
                    WHERE g.goodscode IN (${placeholders})`,
                    batch,
                    false,
                );

                const batchResults = response.map((good: any): GoodPriceDto => {
                    const candidates = [
                        { price: good.REMAINING_PRICE, source: 'remaining-lots' as const },
                        { price: good.RECEIPTS_PRICE, source: 'all-receipts' as const },
                    ];
                    const base = candidates.find(
                        (candidate) => Number.isFinite(Number(candidate.price)) && candidate.price > 0,
                    );
                    return {
                        code: good.GOODSCODE,
                        name: good.NAME,
                        price: good.FREE_STOCK > 0 && base ? Number(base.price) : null,
                        base_source: base?.source ?? 'none',
                        free_stock: Number(good.FREE_STOCK) || 0,
                        ...(!(good.FREE_STOCK > 0) && base ? { purchase_price: Number(base.price) } : {}),
                    };
                });

                allResults.push(...batchResults);
            }

            return allResults;
        }, t);
    }
    async getPerc(codes: string[], t: FirebirdTransaction = null): Promise<GoodPercentDto[]> {
        if (codes.length === 0) return [];

        return this.withTransaction(async (transaction) => {
            const allResults: GoodPercentDto[] = [];
            const batchSize = 50; // Как в других методах

            // Разбиваем на батчи
            for (let i = 0; i < codes.length; i += batchSize) {
                const batch = codes.slice(i, i + batchSize);
                const placeholders = batch.map(() => '?').join(',');

                // Фильтр до FULL JOIN: Firebird не должен соединять весь каталог ради нескольких кодов.
                const pecents = await transaction.query(
                    `SELECT COALESCE(P.GOODSCODE, L.GOODSCODE) AS GOODSCODE,
                            COALESCE(P.PIECES, L.PIECES) AS PIECES,
                            P.PERC_NOR, P.PERC_ADV, P.PERC_MAX, P.PERC_MIN, P.PACKING_PRICE, P.AVAILABLE_PRICE,
                            L.APPLIED_RETURN_RATE AS RETURN_PERC, L.CALCULATED_AT AS RETURN_PERC_AT
                     FROM (SELECT * FROM OZON_PERC WHERE GOODSCODE IN (${placeholders})) P
                     FULL JOIN (SELECT GOODSCODE, PIECES, APPLIED_RETURN_RATE, CALCULATED_AT
                                FROM MP_LOSS_STATS WHERE SERVICE = 'OZON'
                                  AND GOODSCODE IN (${placeholders})) L
                       ON L.GOODSCODE = P.GOODSCODE AND L.PIECES = P.PIECES`,
                    [...batch, ...batch],
                    false,
                );

                const batchResults = pecents.map((percent: any) => ({
                    offer_id: percent.GOODSCODE,
                    pieces: percent.PIECES,
                    perc: percent.PERC_NOR,
                    adv_perc: percent.PERC_ADV,
                    old_perc: percent.PERC_MAX,
                    min_perc: percent.PERC_MIN,
                    packing_price: percent.PACKING_PRICE ?? this.configService.get<number>('SUM_PACK', 10),
                    available_price: percent.AVAILABLE_PRICE,
                    return_perc: percent.RETURN_PERC ?? null,
                    return_perc_at: percent.RETURN_PERC_AT ?? null,
                }));

                allResults.push(...batchResults);
            }

            return allResults;
        }, t);
    }
    /** Пороги ступеней из Trade: PRICE.QUANMOPT (мелкий опт) и PRICE.QUANOPT (опт); в PRICE одна строка на товар. */
    async getQuantityThresholds(
        codes: string[],
        t: FirebirdTransaction = null,
    ): Promise<Map<string, TierThresholdsDto>> {
        const result = new Map<string, TierThresholdsDto>();
        if (codes.length === 0) return result;

        return this.withTransaction(async (transaction) => {
            for (const batch of chunk(codes, 50)) {
                const rows = await transaction.query(
                    `SELECT GOODSCODE, QUANMOPT, QUANOPT FROM PRICE WHERE GOODSCODE IN (${batch.map(() => '?').join(',')})`,
                    batch,
                    false,
                );
                for (const row of rows) {
                    result.set(row.GOODSCODE.toString(), { mopt: row.QUANMOPT, opt: row.QUANOPT });
                }
            }
            return result;
        }, t);
    }

    async setPercents(perc: GoodPercentDto, t: FirebirdTransaction = null): Promise<void> {
        const transaction = t ?? (await this.pool.getTransaction());
        await transaction.execute(
            'UPDATE OR INSERT INTO OZON_PERC (PERC_MIN, PERC_NOR, PERC_MAX, PERC_ADV, PACKING_PRICE,' +
                ' AVAILABLE_PRICE, GOODSCODE, PIECES)' +
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?) MATCHING (GOODSCODE, PIECES)',
            [
                perc.min_perc ?? null,
                perc.perc ?? null,
                perc.old_perc ?? null,
                perc.adv_perc ?? null,
                perc.packing_price ?? null,
                perc.available_price ?? 0,
                goodCode(perc),
                getPieces(perc),
            ],
            !t,
        );
        if (!t)
            notifyPricingInputs(this.eventEmitter, { offers: [`${goodCode(perc)}-${getPieces(perc)}`] }, (error) =>
                this.logger.error(`Не удалось уведомить очередь цен: ${String(error)}`),
            );
    }

    async setWbData(data: GoodWbDto, t: FirebirdTransaction = null): Promise<void> {
        const attribs = [];
        const values = [];
        let count = 0;
        for (const key in data) {
            if (data[key]) {
                count++;
                attribs.push(toUpper(snakeCase(key)));
                values.push(data[key]);
            }
        }
        const transaction = t ?? (await this.pool.getTransaction());
        await transaction.execute(
            `UPDATE OR INSERT INTO WILDBERRIES (${attribs.join()}) VALUES (${'?'
                .repeat(count)
                .split('')
                .join()}) MATCHING (ID)`,
            values,
            !t,
        );
        if (!t && (data.commission !== undefined || data.tariff !== undefined || data.wbCategoriesId !== undefined))
            notifyPricingInputs(this.eventEmitter, { service: 'WB', offers: [String(data.id)] }, (error) =>
                this.logger.error(`Не удалось уведомить очередь цен: ${String(error)}`),
            );
    }

    async setAvitoData(data: GoodAvitoDto, t: FirebirdTransaction = null): Promise<void> {
        return this.withTransaction(async (transaction) => {
            await transaction.execute(
                // DISABLED сбрасывается: заново заведённая привязка обязана снова попадать в выгрузку.
                `UPDATE OR INSERT INTO AVITO_GOOD (ID, GOODSCODE, COEFF, COMMISSION, DISABLED, DISABLED_AT, DISABLED_REASON)
                 VALUES (?, ?, ?, ?, 0, NULL, NULL) MATCHING (ID)`,
                [data.id, data.goodsCode, data.coeff, data.commission],
                false,
            );
        }, t);
    }

    /**
     * Fetches data from the Wildberries database for the given IDs.
     * The data is retrieved in chunks to optimize the query performance
     * and then flattened into a single array of results.
     *
     * @param {string[]} ids - An array of IDs corresponding to the Wildberries data to be retrieved.
     * @return {Promise<GoodWbDto[]>} A promise that resolves to an array of GoodWbDto objects containing the retrieved data.
     */
    async getWbData(ids: string[]): Promise<GoodWbDto[]> {
        const wbData: any[] = flatten(
            await Promise.all(
                chunk(ids, 50).map(async (part: string[]) => {
                    const t = await this.pool.getTransaction();
                    return t.query(
                        `SELECT W.ID, W.TARIFF, W.MIN_PRICE, WC.COMMISSION
                 FROM WILDBERRIES W JOIN WB_CATEGORIES WC on WC.ID = W.WB_CATEGORIES_ID
                 WHERE W.ID IN (${'?'.repeat(part.length).split('').join()})`,
                        part,
                        true,
                    );
                }),
            ),
        );
        return wbData.map(
            (data): GoodWbDto => ({
                id: data.ID,
                commission: data.COMMISSION,
                tariff: data.TARIFF,
                minPrice: data.MIN_PRICE,
            }),
        );
    }

    /**
     * Fetches data from the Avito database for the given IDs.
     * The data is retrieved in chunks to optimize the query performance
     * and then flattened into a single array of results.
     *
     * @param {string[]} ids - An array of IDs corresponding to the Avito data to be retrieved.
     * @return {Promise<GoodAvitoDto[]>} A promise that resolves to an array of GoodAvitoDto objects containing the retrieved data.
     */
    async getAvitoData(ids: string[]): Promise<GoodAvitoDto[]> {
        const avitoData: any[] = flatten(
            await Promise.all(
                chunk(ids, 50).map(async (part: string[]) => {
                    return this.withTransaction(async (transaction) => {
                        return transaction.query(
                            `SELECT ID, GOODSCODE, COEFF, COMMISSION
                     FROM AVITO_GOOD
                     WHERE ID IN (${'?'.repeat(part.length).split('').join()})`,
                            part,
                            false,
                        );
                    });
                }),
            ),
        );
        return avitoData.map(
            (data): GoodAvitoDto => ({
                id: data.ID,
                goodsCode: data.GOODSCODE,
                coeff: data.COEFF,
                commission: data.COMMISSION,
            }),
        );
    }

    /**
     * Свободный код маркировки: введён в оборот, никуда не привязан и не списан.
     * Тот же фильтр, что в процедуре COUNT_FREE_MARKCODES_FOR_GOOD, плюс две колонки
     * списания, которых в ней нет (STATUS=6 их и так отсекает, но фильтр самодостаточен).
     */
    private static readonly FREE_CODE_FILTER =
        'm.STATUS = 5 AND m.TRANSFER_TYPE = 0 AND m.REALPRICECODE IS NULL AND m.REALPRICEFCODE IS NULL ' +
        'AND m.SHOPLOGCODE IS NULL AND m.SPISID IS NULL AND m.SPISSKLADCODE IS NULL AND m.SPISSHOPCODE IS NULL';

    /** Товары, подлежащие маркировке (GOODS_CLASSIF.MARK_REQUIRED = 1). Их сотни — тянем целиком. */
    async getMarkRequiredCodes(t: FirebirdTransaction = null): Promise<Set<string>> {
        if (!isMarkCodesEnabled(this.configService)) return new Set<string>();
        return this.withTransaction(async (transaction) => {
            const rows: any[] = await transaction.query(
                'SELECT DISTINCT GOODSCODE FROM GOODS_CLASSIF WHERE MARK_REQUIRED = 1',
                [],
                false,
            );
            return new Set(rows.map((r) => String(r.GOODSCODE)));
        }, t);
    }

    /**
     * Из переданных товаров — те, у кого есть хоть одна строка в MARKCODES (любая, не только
     * свободная). Товар маркируемый, но кодов не заводилось → считается по старой схеме.
     */
    async getGoodsWithMarkCodes(goodCodes: string[], t: FirebirdTransaction = null): Promise<Set<string>> {
        if (goodCodes.length === 0 || !isMarkCodesEnabled(this.configService)) return new Set<string>();
        return this.withTransaction(async (transaction) => {
            const rows: any[] = await transaction.query(
                `SELECT DISTINCT GOODSCODE FROM MARKCODES WHERE GOODSCODE IN (${goodCodes.map(() => '?').join(',')})`,
                goodCodes,
                false,
            );
            return new Set(rows.map((r) => String(r.GOODSCODE)));
        }, t);
    }

    /**
     * Свободные коды по номиналам: GOODSCODE → (номинал → сколько кодов).
     * Один запрос на всю пачку товаров — крон ходит страницами по 100 SKU,
     * запрос на каждый товар его положит.
     */
    async getFreeMarkCodesByNominal(
        goodCodes: string[],
        t: FirebirdTransaction = null,
    ): Promise<Map<string, Map<number, number>>> {
        const result = new Map<string, Map<number, number>>();
        if (goodCodes.length === 0 || !isMarkCodesEnabled(this.configService)) return result;
        return this.withTransaction(async (transaction) => {
            const rows: any[] = await transaction.query(
                'SELECT m.GOODSCODE, COALESCE(m.QUANTITY, 1) AS NOMINAL, COUNT(*) AS CODES FROM MARKCODES m ' +
                    `WHERE ${Trade2006GoodService.FREE_CODE_FILTER} ` +
                    `AND m.GOODSCODE IN (${goodCodes.map(() => '?').join(',')}) ` +
                    'GROUP BY m.GOODSCODE, COALESCE(m.QUANTITY, 1)',
                goodCodes,
                false,
            );
            for (const row of rows) {
                const code = String(row.GOODSCODE);
                if (!result.has(code)) result.set(code, new Map<number, number>());
                result.get(code).set(Number(row.NOMINAL) || 1, Number(row.CODES) || 0);
            }
            return result;
        }, t);
    }

    /**
     * Живой резерв ПО ЗАКАЗАМ: GOODSCODE → [количество в каждом заказе].
     * Именно построчно, а не суммой: склад закрывает каждый заказ своим кодом, и от разбивки
     * зависит, какие коды уйдут (552601: резерв 7 — это заказы 1, 3, 3).
     */
    async getReservedQuantities(goodCodes: string[], t: FirebirdTransaction = null): Promise<Map<string, number[]>> {
        const result = new Map<string, number[]>();
        if (goodCodes.length === 0) return result;
        return this.withTransaction(async (transaction) => {
            const rows: any[] = await transaction.query(
                'SELECT GOODSCODE, QUANSKLAD + QUANSHOP AS QUAN FROM RESERVEDPOS ' +
                    `WHERE QUANSKLAD + QUANSHOP > 0 AND GOODSCODE IN (${goodCodes.map(() => '?').join(',')})`,
                goodCodes,
                false,
            );
            for (const row of rows) {
                const code = String(row.GOODSCODE);
                if (!result.has(code)) result.set(code, []);
                result.get(code).push(Number(row.QUAN) || 0);
            }
            return result;
        }, t);
    }

    /** Коды (GOODSCODE или SKU), отключённые на данном сервисе. */
    async getDisabledCodes(service: GoodServiceEnum, t: FirebirdTransaction = null): Promise<string[]> {
        return this.withTransaction(async (transaction) => {
            const rows: any[] = await transaction.query(
                'SELECT CODE FROM GOODS_DISABLED WHERE SERVICE = ?',
                [service],
                false,
            );
            return rows.map((r) => r.CODE);
        }, t);
    }

    /** Отметить коды отключёнными на сервисе (идемпотентно). */
    async setGoodsDisabled(codes: string[], service: GoodServiceEnum, t: FirebirdTransaction = null): Promise<void> {
        if (codes.length === 0) return;
        return this.withTransaction(async (transaction) => {
            for (const code of codes) {
                await transaction.execute(
                    'UPDATE OR INSERT INTO GOODS_DISABLED (CODE, SERVICE) VALUES (?, ?) MATCHING (CODE, SERVICE)',
                    [code, service],
                    false,
                );
            }
        }, t);
    }

    /** Снять отключение с кодов на сервисе. */
    async clearGoodsDisabled(codes: string[], service: GoodServiceEnum, t: FirebirdTransaction = null): Promise<void> {
        if (codes.length === 0) return;
        return this.withTransaction(async (transaction) => {
            await transaction.execute(
                `DELETE FROM GOODS_DISABLED WHERE SERVICE = ? AND CODE IN (${codes.map(() => '?').join(',')})`,
                [service, ...codes],
                false,
            );
        }, t);
    }

    async getAllAvitoGoods(): Promise<GoodAvitoDto[]> {
        return this.withTransaction(async (transaction) => {
            const result = await transaction.query(
                'SELECT ID, GOODSCODE, COEFF, COMMISSION FROM AVITO_GOOD WHERE COALESCE(DISABLED, 0) = 0',
                [],
                false,
            );
            return result.map((row: any) => ({
                id: row.ID,
                goodsCode: row.GOODSCODE,
                coeff: row.COEFF,
                commission: row.COMMISSION,
            }));
        });
    }

    /**
     * Помечает привязки отключёнными (объявление удалено на Авито).
     * ID в AVITO_GOOD — VARCHAR(20), поэтому биндим строки как есть, без приведения к числу.
     */
    async disableAvitoGoods(ids: string[], reason: string, t: FirebirdTransaction = null): Promise<void> {
        if (ids.length === 0) return;
        return this.withTransaction(async (transaction) => {
            for (const part of chunk(ids, 50)) {
                await transaction.execute(
                    `UPDATE AVITO_GOOD
                     SET DISABLED = 1, DISABLED_AT = CURRENT_TIMESTAMP, DISABLED_REASON = ?
                     WHERE ID IN (${'?'.repeat(part.length).split('').join()})`,
                    [reason, ...part],
                    false,
                );
            }
        }, t);
    }

    async getQuantities(goodCodes: string[], t: FirebirdTransaction = null): Promise<Map<string, number>> {
        return new Map(
            (await this.in(goodCodes, t)).map((good) => [good.code.toString(), good.quantity - good.reserve]),
        );
    }

    // Not used. Should be removed.
    /*
    async updateCountForService(service: ICountUpdateable, args: any): Promise<number> {
        const serviceGoods = await service.getGoodIds(args);
        if (serviceGoods.goods.size === 0) return 0;
        const goodIds: string[] = skusToGoodIds(Array.from(serviceGoods.goods.keys()));
        const goods = await this.getQuantities(goodIds);
        const updateGoods: Map<string, number> = new Map();
        for (const [id, count] of serviceGoods.goods) {
            const item = new StringToIOfferIdableAdapter(id);
            const goodCount = productQuantity(goods.get(goodCode(item)), goodQuantityCoeff(item));
            if (count !== goodCount) {
                updateGoods.set(id, goodCount);
            }
        }
        let count = updateGoods.size === 0 ? 0 : await service.updateGoodCounts(updateGoods);
        if (serviceGoods.nextArgs) {
            count += await this.updateCountForService(service, serviceGoods.nextArgs);
        }
        return count;
    }
    */

    async generatePercentsForService(
        service: IPriceUpdateable | null,
        skus: string[],
        goodPercentsDto?: Map<string, Partial<GoodPercentDto>>,
        known?: PricesContextDto,
    ): Promise<GoodPercentDto[]> {
        const { goods, percents, products } = known
            ? await this.priceCalculationHelper.preparePricesContext(service, skus, this, null, known)
            : await this.priceCalculationHelper.preparePricesContext(service, skus, this);

        const results: GoodPercentDto[] = [];

        for (const product of products) {
            const sku = product.getSku();
            const gCode = goodCode({ offer_id: sku });
            const gCoeff = goodQuantityCoeff({ offer_id: sku });
            // Ищем существующий percent или создаём дефолтный
            const existingPercent = percents.find((p) => p.offer_id.toString() === gCode && p.pieces === gCoeff);

            const dto = goodPercentsDto?.get(sku);

            const percent: GoodPercentDto = existingPercent ?? {
                offer_id: gCode,
                pieces: gCoeff,
                old_perc: this.configService.get<number>('PERC_MAX', 50),
                perc: this.configService.get<number>('PERC_NOR', 25),
                min_perc: this.configService.get<number>('PERC_MIN', 15),
                adv_perc: 0,
                packing_price: this.configService.get<number>('SUM_PACK', 10),
                available_price: 0,
            };

            const effectivePercent = {
                ...percent,
                ...dto,
                available_price: dto?.available_price ?? percent.available_price,
                offer_id: gCode,
                pieces: gCoeff,
            };
            const base = this.priceCalculationHelper.getPriceBase(product, goods, [effectivePercent], known?.prices);
            const incoming_price = base.incoming_price;
            if (!(incoming_price > 0)) {
                logRepeated(this.logger, 'Не рассчитана цена без базы или свободного остатка', sku, 'warn');
                continue;
            }
            const adv_perc = dto?.adv_perc ?? percent.adv_perc;
            const available_price = dto?.available_price ?? percent.available_price;
            const packing_price = dto?.packing_price ?? percent.packing_price;

            const initialPrice = {
                ...ozonReturnPriceFields(product, percent.return_perc),
                ...productLossPriceFields(product, goods),
                adv_perc,
                fbs_direct_flow_trans_max_amount: product.getTransMaxAmount(),
                incoming_price,
                available_price: base.available_price,
                base_source: base.base_source,
                offer_id: sku,
                sales_percent: product.getSalesPercent(),
                sum_pack: packing_price,
                min_perc: 0,
                perc: 0,
                old_perc: 0,
            };

            try {
                calculateMarketplaceLossCosts(initialPrice.lossCosts, 0);
            } catch (error) {
                this.logger.warn(`${sku}: ${error.message}`);
                continue;
            }
            const { min_perc, perc, old_perc } = this.priceCalculationHelper.adjustPercents(initialPrice, service);

            results.push({
                ...percent,
                perc,
                old_perc,
                min_perc,
                adv_perc,
                available_price,
                packing_price,
            });
        }

        return results;
    }

    async updatePercentsForService(
        service: IPriceUpdateable,
        skus: string[],
        goodPercentsDto?: Map<string, Partial<GoodPercentDto>>,
    ): Promise<void> {
        const updatedPercents = await this.generatePercentsForService(service, skus, goodPercentsDto);
        // Убираем дубли по GOODSCODE и PIECES, оставляя только первый
        const seen = new Set<string>();
        const uniquePercents = updatedPercents.filter((percent) => {
            const key = `${percent.offer_id}_${percent.pieces}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        for (const batch of chunk(uniquePercents, 50)) {
            await Promise.all(
                batch.map(async (percent) => {
                    try {
                        await this.setPercents(percent);
                    } catch (err) {
                        this.logger?.error?.(
                            `setPercents error for GOODSCODE=${percent.offer_id}, PIECES=${percent.pieces}: ${err?.message}`,
                            err?.stack,
                        );
                        // Продолжаем с остальными
                    }
                }),
            );
        }
    }

    /**
     * Updates the price for the given service using the provided SKUs, price data, and coefficient calculations.
     *
     * @param {IPriceUpdateable} service - The service interface that supports price update operations.
     * @param {string[]} skus - The list of marketplace SKU identifiers for which the prices need to be updated.
     * @param {Map<string, UpdatePriceDto>} [prices] - An optional map of SKU to price update data (incoming prices).
     * @return {Promise<any>} Returns a promise that resolves with the result of the update operation, or null if no updates were needed.
     */
    async updatePriceForService(
        service: IPriceUpdateable,
        skus: string[],
        prices?: Map<string, UpdatePriceDto>,
    ): Promise<any> {
        return (await this.repriceForService(service, skus, prices)).response;
    }

    async repriceForService(
        service: IPriceUpdateable,
        skus: string[],
        prices?: Map<string, UpdatePriceDto>,
        context?: IJobContext,
        sendBatch?: import('../interfaces/IGood').SendCalculatedBatch,
    ): Promise<PriceUpdateReport> {
        const snapshot = priceUpdateQueue.reader(service.priceUpdateKey, skus);
        const { priceables, skipped } = await this.collectPriceables(service, skus, prices);
        const coeffs = service.getObtainCoeffs();
        const calculated = await calculatePriceBatch(priceables, coeffs, context);
        skipped.push(...calculated.skipped);
        if (sendBatch) {
            await jobCheckpoint(context);
            const sent = calculated.prices;
            return { coeffs, inputs: priceables, sent, skipped, response: sent.length ? await sendBatch(sent, snapshot) : null };
        }
        if (!service.priceUpdateKey) {
            const sent = calculated.prices;
            return {
                coeffs,
                inputs: priceables,
                sent,
                skipped,
                response: sent.length ? await service.updatePrices(sent) : null,
            };
        }
        const update =
            calculated.prices.length && service.preparePriceUpdates
                ? await service.preparePriceUpdates()
                : (rows: UpdatePriceDto[]) => service.updatePrices(rows);
        const sent: UpdatePriceDto[] = [],
            results: any[] = [];
        const pricingSnapshots = new Map<string, PricingSnapshot>();
        for (const target of calculated.prices) {
            await jobCheckpoint(context);
            try {
                const response = await priceUpdateQueue.run(
                    service.priceUpdateKey,
                    async () => {
                        await jobCheckpoint(context);
                        priceUpdateQueue.assertCurrent(snapshot([target.offer_id]));
                        setJobActivity(service.priceUpdateKey, 'Проверка запроса цены');
                        sent.push(target);
                        try {
                            return await update([target]);
                        } finally {
                            priceUpdateQueue.changed(service.priceUpdateKey, [target.offer_id]);
                            pricingSnapshots.set(
                                target.offer_id,
                                priceUpdateQueue.capture(service.priceUpdateKey, [target.offer_id]),
                            );
                        }
                    },
                    {
                        priority: 'background',
                        onWaiting: (waiting) => {
                            if (context) context.progress.counters.waiting = Number(waiting);
                        },
                    },
                );
                results.push(response);
            } catch (error) {
                if (!sent.includes(target))
                    skipped.push({
                        offer_id: target.offer_id,
                        reason: 'pricing-data',
                        failureKind: pricingFailureKind(error),
                        message: error.message,
                    });
                else
                    results.push(
                        service.priceUpdateKey === 'ozon'
                            ? {
                                  result: [
                                      {
                                          offer_id: target.offer_id,
                                          updated: false,
                                          errors: [{ code: 'request_failed', message: error.message }],
                                      },
                                  ],
                              }
                            : {
                                  error: true,
                                  results: [{ offer_id: target.offer_id, status: 'error', message: error.message }],
                              },
                    );
            }
        }
        const response =
            service.priceUpdateKey === 'ozon'
                ? { result: results.flatMap((r) => r?.result ?? []) }
                : {
                      error: results.some((r) => r?.error),
                      results: results.flatMap((r) => r?.results ?? []),
                      uploadIds: results.flatMap((r) => r?.uploadIds ?? []),
                  };
        return { coeffs, inputs: priceables, sent, skipped, response, pricingSnapshots };
    }

    async buildPriceables(
        service: IPriceUpdateable | null,
        skus: string[],
        prices?: Map<string, UpdatePriceDto>,
        onSkip?: (skip: PriceSkip) => void,
    ): Promise<IPriceable[]> {
        const { priceables, skipped } = await this.collectPriceables(service, skus, prices);
        skipped.forEach((row) => onSkip?.(row));
        const unknownLoss = skipped.find((row) => row.reason === 'loss-data' || row.reason === 'pricing-data');
        if (!onSkip && skus.length === 1 && unknownLoss)
            throw new Error(`${unknownLoss.offer_id}: ${unknownLoss.message}`);
        return priceables;
    }

    /**
     * Выбор базы выполняется после сопоставления наценок своей фасовки.
     * prices() отдаёт только закупку за штуку; рыночная цена берётся из своей строки OZON_PERC.
     */
    private async collectPriceables(
        service: IPriceUpdateable | null,
        skus: string[],
        prices?: Map<string, UpdatePriceDto>,
    ): Promise<{ priceables: IPriceable[]; skipped: PriceSkip[] }> {
        const skipped: PriceSkip[] = [];
        const stocks = await service?.getPricingAvailability?.(skus);
        const active = stocks ? skus.filter(offer => {
            const stock = stocks.get(offer);
            if (stock?.state === 'available') return true;
            skipped.push(stock?.state === 'empty' ? { offer_id: offer, reason: 'no-free-stock' } : {
                offer_id: offer, reason: 'pricing-data', failureKind: 'temporary',
                message: stock?.state === 'unknown' ? stock.message : 'Не удалось проверить наличие товара',
            });
            return false;
        }) : skus;
        if (!active.length) return { priceables: [], skipped };
        const { goods, percents, products } = await this.priceCalculationHelper.preparePricesContext(
            service,
            active,
            this,
            null,
            undefined,
            (offer_id, error) =>
                skipped.push({
                    offer_id,
                    reason: 'pricing-data',
                    failureKind: pricingFailureKind(error),
                    message: error instanceof Error ? error.message : String(error),
                }),
            stocks,
        );

        await completePricePercents(active, this, { goods, percents, prices });

        const priceables: IPriceable[] = [];
        for (const [index, product] of products.entries()) {
            if (index % 50 === 0) await jobCheckpoint();
            try {
                const base = this.priceCalculationHelper.getPriceBase(product, goods, percents, prices);
                const incoming_price = base.incoming_price;
                if (!(incoming_price > 0)) {
                    const reason = base.skipReason ?? 'no-base';
                    skipped.push({ offer_id: product.getSku(), reason });
                    if (reason === 'no-base')
                        logRepeated(this.logger, 'Нет базы для расчёта цены', product.getSku(), 'warn');
                } else {
                    const gCode = goodCode({ offer_id: product.getSku() });
                    const gCoeff = goodQuantityCoeff({ offer_id: product.getSku() });
                    const { min_perc, perc, old_perc, adv_perc, packing_price, available_price, return_perc } =
                        percents.find((p) => p.offer_id.toString() === gCode && p.pieces === gCoeff) || {
                            adv_perc: 0,
                            old_perc: this.configService.get<number>('PERC_MAX', 50),
                            perc: this.configService.get<number>('PERC_NOR', 25),
                            min_perc: this.configService.get<number>('PERC_MIN', 15),
                            packing_price: this.configService.get<number>('SUM_PACK', 10),
                            available_price: 0,
                        };

                    const losses = productLossPriceFields(product, goods);
                    try {
                        calculateMarketplaceLossCosts(losses.lossCosts, 0);
                    } catch (error) {
                        skipped.push({
                            offer_id: product.getSku(),
                            reason: 'loss-data',
                            failureKind: 'data',
                            message: error.message,
                        });
                        continue;
                    }
                    priceables.push({
                        ...losses,
                        ...ozonReturnPriceFields(product, return_perc),
                        base_source: base.base_source,
                        adv_perc,
                        fbs_direct_flow_trans_max_amount: product.getTransMaxAmount(),
                        incoming_price,
                        available_price: base.available_price,
                        min_perc,
                        offer_id: product.getSku(),
                        old_perc,
                        perc,
                        sales_percent: product.getSalesPercent(),
                        sum_pack: packing_price,
                    });
                }
            } catch (error) {
                skipped.push({
                    offer_id: product.getSku(),
                    reason: 'pricing-data',
                    failureKind: 'data',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
        const found = new Set([...priceables, ...skipped].map((row) => row.offer_id));
        for (const offer_id of skus)
            if (!found.has(offer_id))
                skipped.push({
                    offer_id,
                    reason: 'pricing-data',
                    failureKind: 'data',
                    message: 'Карточка товара не найдена в кабинете',
                });
        return { priceables, skipped };
    }

    @Cron('0 0 9-19 * * 1-6', { name: 'checkGoodCount' })
    async checkCounts(): Promise<any[]> {
        if (this.countsRunning) return [];
        this.countsRunning = true;
        try {
            const t = await this.pool.getTransaction();
            const res = await t.query('SELECT GOODSCODE FROM GOODSCOUNTCHANGE WHERE CHANGED=1', [], true);
            if (res.length === 0) return;
            this.eventEmitter.emit(
                'counts.changed',
                await this.in(
                    res.map((r) => r.GOODSCODE),
                    null,
                ),
            );
            await Promise.all(
                chunk(res, 50).map(async (part: any) => {
                    const t = await this.pool.getTransaction();
                    const codes = part.map((good) => good.GOODSCODE);
                    return t.execute(
                        `UPDATE GOODSCOUNTCHANGE SET CHANGED=0 WHERE GOODSCODE IN (${'?'
                            .repeat(codes.length)
                            .split('')
                            .join()})`,
                        codes,
                        true,
                    );
                }),
            );
        } finally {
            this.countsRunning = false;
        }
    }

    @OnEvent('counts.changed', { async: true })
    async checkBounds(goods: GoodDto[]): Promise<void> {
        const t = await this.pool.getTransaction();
        const bounds = await t.query(
            `SELECT
                goodscode,
                sum(quan) as amount,
                count(quan) as quan,
                (SELECT bound_quan_shop FROM bound_quan WHERE bound_quan.goodscode = pr_meta.goodscode) as bound
            FROM pr_meta
            WHERE (shopoutcode IS NOT NULL OR podbposcode IS NOT NULL OR realpricefcode IS NOT NULL)
                AND data >= ?
                AND data <= ?
                AND goodscode IN (${goods.map(() => '?').join(',')})
            GROUP BY goodscode`,
            [DateTime.now().minus({ month: 1 }).toJSDate(), new Date(), ...goods.map((good) => good.code)],
            true,
        );
        for (const bound of bounds) {
            const good: GoodDto = find(goods, { code: bound.GOODSCODE });
            const quantity = good.quantity - (good.reserve ?? 0);
            const halfStoreKey = `half_store:${good.code}`;
            const boundCheckKey = `bound_check:${good.code}`;

            if (quantity < bound.AMOUNT / 2 && bound.QUAN > 1) {
                if (!(await this.cacheManager.get(halfStoreKey))) {
                    this.eventEmitter.emit('half.store', good, bound);
                    await this.cacheManager.set(halfStoreKey, true);
                }
            } else {
                await this.cacheManager.del(halfStoreKey);
            }

            if (bound.BOUND !== null && quantity <= bound.BOUND) {
                if (!(await this.cacheManager.get(boundCheckKey))) {
                    this.eventEmitter.emit('bound.check', good, bound);
                    await this.cacheManager.set(boundCheckKey, true);
                }
            } else {
                await this.cacheManager.del(boundCheckKey);
            }
        }
    }

    async updateWbCategory(wbCard: WbCardDto): Promise<void> {
        const t = await this.pool.getTransaction();
        await t.execute(
            'UPDATE OR INSERT INTO WB_CATEGORIES (ID, COMMISSION, NAME, PARENT_ID, PARENT_NAME) VALUES (?, ?, ?, ?, ?) MATCHING (ID)',
            [
                wbCard.subjectID,
                wbCard.kgvpMarketplace ?? 25,
                wbCard.subjectName,
                wbCard.parentID ?? null,
                wbCard.parentName ?? null,
            ],
            true,
        );
    }

    async getWbCategoryByName(name: string): Promise<WbCommissionDto> {
        const t = await this.pool.getTransaction();
        const res = await t.query('SELECT * FROM WB_CATEGORIES WHERE NAME = ?', [name], true);
        return res.length > 0
            ? {
                  id: res[0].ID,
                  name: res[0].NAME,
                  commission: res[0].COMMISSION,
              }
            : null;
    }

    /**
     * Обнуляет значение AVAILABLE_PRICE для всех товаров или указанного списка
     */
    async resetAvailablePrice(goodCodes?: string[], t?: FirebirdTransaction): Promise<void> {
        await this.withTransaction(async (transaction) => {
            // Если goodCodes не указан или пустой, обнуляем для всех товаров
            if (!goodCodes || goodCodes.length === 0) {
                await transaction.execute('UPDATE OZON_PERC SET AVAILABLE_PRICE = 0', []);
                return;
            }

            // Размер пакета (максимальное количество кодов в одном запросе)
            const batchSize = 50;

            // Разбиваем список на пакеты
            for (let i = 0; i < goodCodes.length; i += batchSize) {
                const batch = goodCodes.slice(i, i + batchSize);
                const placeholders = batch.map(() => '?').join(',');
                const query = `UPDATE OZON_PERC SET AVAILABLE_PRICE = 0 WHERE GOODSCODE IN (${placeholders})`;

                await transaction.execute(query, batch);
            }
        }, t);
        if (!t)
            notifyPricingInputs(this.eventEmitter, goodCodes?.length ? { codes: goodCodes } : {}, (error) =>
                this.logger.error(`Не удалось уведомить очередь цен: ${String(error)}`),
            );
    }
}
