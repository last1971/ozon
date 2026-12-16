import { logRepeated } from '../helpers/log-repeated';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ProductService } from '../product/product.service';
import { YandexOfferService } from '../yandex.offer/yandex.offer.service';
import { ExpressOfferService } from '../yandex.offer/express.offer.service';
import { WbCardService } from '../wb.card/wb.card.service';
import { AvitoCardService } from '../avito.card/avito.card.service';
import { SyliusProductService } from '../sylius/sylius.product.service';
import { GOOD_SERVICE, IGood } from '../interfaces/IGood';
import { AVITO_GOOD_STORE, IAvitoGoodStore } from '../interfaces/i.avito.good.store';
import { ICountUpdateable } from '../interfaces/ICountUpdatebale';
import { GoodServiceEnum } from './good.service.enum';
import { ResultDto } from '../helpers/dto/result.dto';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { IsSwitchedDto } from './dto/is.switched.dto';
import { chunk } from 'lodash';
import { Cron } from '@nestjs/schedule';
import { GoodDto } from './dto/good.dto';
import { ConfigService } from '@nestjs/config';
import { Environment } from '../env.validation';
import { ProductInfoDto } from '../product/dto/product.info.dto';
import { GoodsCountProcessor } from '../helpers/good/goods.count.processor';
import { DisabledLevel, isDisabled, loadRows, parseDisabled, readColumnByHeader } from '../helpers';
import { GoodWbDto } from './dto/good.wb.dto';
import { GoodAvitoDto } from './dto/good.avito.dto';
import { GoodPercentDto } from './dto/good.percent.dto';
import { CommandChainAsync } from '../helpers/command/command.chain.async';
import { IDisableGoodsContext } from './commands/i.disable.goods.context';
import { ResolveDisableTokensCommand } from './commands/resolve-disable-tokens.command';
import { WriteDisabledFlagCommand } from './commands/write-disabled-flag.command';
import { ClearDisabledFlagCommand } from './commands/clear-disabled-flag.command';
import { PushZeroCountsCommand } from './commands/push-zero-counts.command';
import { RestoreCountsCommand } from './commands/restore-counts.command';

@Injectable()
export class ExtraGoodService implements OnApplicationBootstrap {
    private logger = new Logger(ExtraGoodService.name);
    private services: Map<
        GoodServiceEnum,
        { service: ICountUpdateable; isSwitchedOn: boolean; skuListLoadFailed?: boolean }
    >;
    constructor(
        private productService: ProductService,
        private yandexOffer: YandexOfferService,
        private expressOffer: ExpressOfferService,
        private wbCard: WbCardService,
        private avitoCard: AvitoCardService,
        private syliusProduct: SyliusProductService,
        @Inject(GOOD_SERVICE) private goodService: IGood,
        @Inject(AVITO_GOOD_STORE) private avitoStore: IAvitoGoodStore,
        private configService: ConfigService,
        private eventEmitter: EventEmitter2,
        private resolveDisableTokensCommand: ResolveDisableTokensCommand,
        private writeDisabledFlagCommand: WriteDisabledFlagCommand,
        private clearDisabledFlagCommand: ClearDisabledFlagCommand,
        private pushZeroCountsCommand: PushZeroCountsCommand,
        private restoreCountsCommand: RestoreCountsCommand,
        private goodsCountProcessor: GoodsCountProcessor,
    ) {
        this.services = new Map<GoodServiceEnum, { service: ICountUpdateable; isSwitchedOn: boolean }>();
        const services = this.configService.get<GoodServiceEnum[]>('SERVICES', []);
        if (services.includes(GoodServiceEnum.OZON))
            this.services.set(GoodServiceEnum.OZON, { service: this.productService, isSwitchedOn: true });
        if (services.includes(GoodServiceEnum.WB))
            this.services.set(GoodServiceEnum.WB, { service: this.wbCard, isSwitchedOn: true });
        if (services.includes(GoodServiceEnum.EXPRESS))
            this.services.set(GoodServiceEnum.EXPRESS, { service: this.expressOffer, isSwitchedOn: true });
        if (services.includes(GoodServiceEnum.YANDEX))
            this.services.set(GoodServiceEnum.YANDEX, { service: this.yandexOffer, isSwitchedOn: true });
        if (services.includes(GoodServiceEnum.AVITO))
            this.services.set(GoodServiceEnum.AVITO, { service: this.avitoCard, isSwitchedOn: true });
        if (services.includes(GoodServiceEnum.SYLIUS))
            this.services.set(GoodServiceEnum.SYLIUS, { service: this.syliusProduct, isSwitchedOn: true });
    }

    /**
     * Публичный метод для получения сервиса обновления количества товаров.
     * Возвращает сервис ICountUpdateable, если он найден и включен, иначе null.
     * @param serviceEnum - Тип сервиса (маркетплейса)
     */
    public getCountUpdateableService(serviceEnum: GoodServiceEnum): ICountUpdateable | null {
        return this.services.get(serviceEnum)?.service || null;
    }

    async updateService(serviceEnum: GoodServiceEnum): Promise<ResultDto> {
        const service = this.services.get(serviceEnum);
        if (!service) {
            return {
                isSuccess: false,
                message: `Service ${serviceEnum} not configured`,
            };
        }
        return {
            isSuccess: service.isSwitchedOn,
            message: service.isSwitchedOn
                ? `Was updated ${await this.goodsCountProcessor.processGoodsCountForService(
                      this.services,
                      serviceEnum,
                      '',
                  )} offers in ${serviceEnum}`
                : `${serviceEnum} switched off`,
        };
    }

    async serviceIsSwitchedOn(isSwitchedDto: IsSwitchedDto): Promise<ResultDto> {
        const service = this.services.get(isSwitchedDto.service);
        if (!service) {
            return {
                isSuccess: false,
                message: `Service ${isSwitchedDto.service} not configured`,
            };
        }
        service.isSwitchedOn = isSwitchedDto.isSwitchedOn;
        let count: number;
        if (isSwitchedDto.isSwitchedOn) {
            count = await this.goodsCountProcessor.processGoodsCountForService(
                this.services,
                isSwitchedDto.service,
                '',
            );
        } else {
            count = await this.resetBalances(isSwitchedDto.service);
        }
        return {
            isSuccess: true,
            message: `Service ${isSwitchedDto.service} ${
                isSwitchedDto.isSwitchedOn
                    ? `is switched on and restore ${count} skus`
                    : `is switched off and reset ${count} skus`
            }`,
        };
    }

    async resetBalances(serviceEnum: GoodServiceEnum): Promise<number> {
        const service = this.services.get(serviceEnum);
        if (!service.isSwitchedOn) {
            return this.zeroBalances(serviceEnum, service.service.skuList);
        }
        return 0;
    }

    /**
     * Ядро обнуления остатков: пушит 0 для переданных SKU чанками по 100.
     * Переиспользуется resetBalances (весь сервис) и PushZeroCountsCommand (подмножество).
     */
    async zeroBalances(serviceEnum: GoodServiceEnum, skuList: string[]): Promise<number> {
        const service = this.services.get(serviceEnum);
        let count = 0;
        for (const skus of chunk(skuList, 100)) {
            const updateSkus = new Map<string, number>(skus.map((sku) => [sku, 0]));
            count += await service.service.updateGoodCounts(updateSkus);
        }
        return count;
    }

    /**
     * Отключить товары/фасовки на маркете (durable): пишет GOODS_DISABLED и пушит 0.
     * level='good' → весь товар (GOODSCODE), level='sku' → точная фасовка.
     */
    async disable(serviceEnum: GoodServiceEnum, skus: string[], level: DisabledLevel): Promise<ResultDto> {
        if (!this.services.get(serviceEnum)) {
            return { isSuccess: false, message: `Service ${serviceEnum} not configured` };
        }
        const chain = new CommandChainAsync<IDisableGoodsContext>([
            this.resolveDisableTokensCommand,
            this.writeDisabledFlagCommand,
            this.pushZeroCountsCommand,
        ]);
        const ctx = await chain.execute({ service: serviceEnum, inputSkus: skus, level, errors: [] });
        return this.toResult(ctx, 'disabled');
    }

    /**
     * Включить товары/фасовки на маркете: снимает GOODS_DISABLED и возвращает реальный склад.
     */
    async enable(serviceEnum: GoodServiceEnum, skus: string[], level: DisabledLevel): Promise<ResultDto> {
        if (!this.services.get(serviceEnum)) {
            return { isSuccess: false, message: `Service ${serviceEnum} not configured` };
        }
        const chain = new CommandChainAsync<IDisableGoodsContext>([
            this.resolveDisableTokensCommand,
            this.clearDisabledFlagCommand,
            this.restoreCountsCommand,
        ]);
        const ctx = await chain.execute({ service: serviceEnum, inputSkus: skus, level, errors: [] });
        return this.toResult(ctx, 'enabled');
    }

    /**
     * Снять заморозку со ВСЕГО сервиса: читает все коды из GOODS_DISABLED и
     * возвращает реальный склад. Хранимые коды уже закодированы (tokens),
     * поэтому resolve не нужен — enable-цепочка из clear + restore.
     */
    async enableAll(serviceEnum: GoodServiceEnum): Promise<ResultDto> {
        if (!this.services.get(serviceEnum)) {
            return { isSuccess: false, message: `Service ${serviceEnum} not configured` };
        }
        const tokens = await this.goodService.getDisabledCodes(serviceEnum);
        if (tokens.length === 0) {
            return { isSuccess: true, message: `Service ${serviceEnum} enabled 0 skus` };
        }
        const chain = new CommandChainAsync<IDisableGoodsContext>([
            this.clearDisabledFlagCommand,
            this.restoreCountsCommand,
        ]);
        const ctx = await chain.execute({ service: serviceEnum, inputSkus: [], level: 'sku', tokens, errors: [] });
        return this.toResult(ctx, 'enabled');
    }

    private toResult(ctx: IDisableGoodsContext, verb: 'disabled' | 'enabled'): ResultDto {
        if (ctx.stopChain) {
            return { isSuccess: false, message: (ctx.errors ?? []).join('; ') || 'stopped' };
        }
        return { isSuccess: true, message: `Service ${ctx.service} ${verb} ${ctx.count ?? 0} skus` };
    }

    /** Столбец SKU из xlsx (заголовок «SKU»/«Артикул»/«Артикул продавца»). */
    async skusFromFile(buffer: Buffer): Promise<string[]> {
        return readColumnByHeader(buffer, ['SKU', 'sku', 'Артикул продавца', 'Артикул']);
    }

    /** Список сконфигурированных сервисов с их состоянием вкл/выкл. */
    listServices(): { service: GoodServiceEnum; isSwitchedOn: boolean }[] {
        return Array.from(this.services.entries()).map(([service, v]) => ({
            service,
            isSwitchedOn: v.isSwitchedOn,
        }));
    }

    /** Замороженные коды сервиса, раскодированные в { code, level }. */
    async getDisabled(serviceEnum: GoodServiceEnum): Promise<{ code: string; level: DisabledLevel }[]> {
        const codes = await this.goodService.getDisabledCodes(serviceEnum);
        return codes.map(parseDisabled);
    }

    /** Сводка по сервису: вкл/выкл + активные/замороженные SKU. */
    async getStatus(serviceEnum: GoodServiceEnum): Promise<{
        isSwitchedOn: boolean;
        total: number;
        active: number;
        disabled: { code: string; level: DisabledLevel }[];
    }> {
        const entry = this.services.get(serviceEnum);
        if (!entry) return { isSwitchedOn: false, total: 0, active: 0, disabled: [] };
        const skuList = entry.service.skuList ?? [];
        const stored = await this.goodService.getDisabledCodes(serviceEnum);
        const disabledSet = new Set(stored);
        const offCount = skuList.filter((sku) => isDisabled(sku, disabledSet)).length;
        return {
            isSwitchedOn: entry.isSwitchedOn,
            total: skuList.length,
            active: skuList.length - offCount,
            disabled: stored.map(parseDisabled),
        };
    }

    /**
     * Фоновая загрузка SKU всех площадок. Хук её только запускает и НЕ ждёт:
     * иначе порт открывается после выкачки всех каталогов (на магазине 1–2 мин и растёт),
     * а watchdog за 3 минуты без ответа уводит сервис в цикл рестартов.
     * Кто зависит от skuList (события остатков, крон сверки) — ждёт whenSkuListsReady().
     */
    private skuListsReady: Promise<void> = Promise.resolve();

    onApplicationBootstrap(): void {
        if (this.configService.get<Environment>('NODE_ENV') !== 'production') {
            return;
        }
        this.skuListsReady = this.loadAllSkuLists();
    }

    /** Ждёт окончания фоновой загрузки SKU (мгновенно, если она уже прошла или не запускалась). */
    whenSkuListsReady(): Promise<void> {
        return this.skuListsReady;
    }

    /**
     * Все площадки параллельно — они независимы (свой маркетплейс, свой skuList, свой ключ Map).
     * loadSkuList сам ловит падение, пишет лог и шлёт уведомление; allSettled — подстраховка от неожиданного throw.
     */
    private async loadAllSkuLists(): Promise<void> {
        const started = Date.now();
        const keys = Array.from(this.services.keys());
        const results = await Promise.allSettled(keys.map((serviceEnum) => this.loadSkuList(serviceEnum)));
        const failed = keys.filter((_, i) => results[i].status === 'rejected' || !results[i].value.isSuccess);
        const seconds = Math.round((Date.now() - started) / 1000);
        const tail = failed.length ? `; не загружены: ${failed.join(', ')}` : '';
        this.logger.log(`Загрузка SKU всех площадок завершена за ${seconds} с${tail}`);
    }

    async loadSkuList(serviceEnum: GoodServiceEnum): Promise<ResultDto> {
        const service = this.services.get(serviceEnum);
        if (!service) {
            return {
                isSuccess: false,
                message: `Service ${serviceEnum} not configured`,
            };
        }
        if (service.isSwitchedOn) {
            const started = Date.now();
            try {
                await service.service.loadSkuList();
                service.skuListLoadFailed = false;
                this.logger.log(
                    `Service ${serviceEnum}: ${service.service.skuList.length} SKU за ${Math.round((Date.now() - started) / 1000)} с`,
                );
            } catch (error) {
                service.isSwitchedOn = false;
                service.skuListLoadFailed = true;
                const subject = `Сервис ${serviceEnum} отключён: ошибка загрузки SKU`;
                let message = error.message;
                if (error.response?.data) {
                    try {
                        message += '\nОтвет: ' + JSON.stringify(error.response.data);
                    } catch {
                        // тело ответа не сериализуется — оставляем только error.message
                    }
                }
                this.logger.error(`${subject}. ${message}`);
                this.eventEmitter.emit('error.message', subject, message);
                return { isSuccess: false, message: subject };
            }
        }
        return {
            isSuccess: service.isSwitchedOn,
            message: `Service ${serviceEnum} ${service.isSwitchedOn ? 'load sku list' : 'is switched off'}`,
        };
    }

    @Cron('0 0 9-19 * * 1-6', { name: 'controlCheckGoodCount' })
    async checkGoodCount(): Promise<void> {
        await this.skuListsReady;
        for (const service of this.services.keys()) {
            this.logger.log(
                `Update quantity for ${await this.goodsCountProcessor.processGoodsCountForService(
                    this.services,
                    service,
                    '',
                )} goods in ${service}`,
            );
        }
    }

    @OnEvent('counts.changed', { async: true })
    async countsChanged(goods: GoodDto[]): Promise<void> {
        await this.skuListsReady;
        const sample = goods.slice(0, 3).map((g) => g.code).join(', ');
        logRepeated(this.logger, 'Изменились остатки', `${goods.length} SKU, первые коды ${sample}`);

        await this.goodsCountProcessor.processGoodsCountChanges(this.services, goods);
    }

    async getProductInfo(offer_id: string[], service: GoodServiceEnum): Promise<ProductInfoDto[]> {
        return this.services.get(service).service.infoList(offer_id);
    }

    tradeSkusToServiceSkus(tradeSkus: string[], serviceEnum: GoodServiceEnum): string[] {
        const service = this.getCountUpdateableService(serviceEnum);
        if (!service || !service.skuList) return [];
        return service.skuList.filter((serviceSku) =>
            tradeSkus.some((tradeSku) => serviceSku === String(tradeSku) || serviceSku.startsWith(`${tradeSku}-`)),
        );
    }

    /** Ошибка загрузки не равна пустому каталогу. Переключатель остатков не запрещает пересчёт цены. */
    isSkuListAvailable(serviceEnum: GoodServiceEnum): boolean {
        const entry = this.services.get(serviceEnum);
        return !!entry && !entry.skuListLoadFailed && Array.isArray(entry.service.skuList);
    }

    getSkuList(serviceEnum: GoodServiceEnum): string[] {
        const service = this.getCountUpdateableService(serviceEnum);
        return service?.skuList || [];
    }

    async importWbFromXlsx(buffer: Buffer): Promise<{ updated: number; errors: number }> {
        let updated = 0,
            errors = 0;
        for (const row of await loadRows(buffer)) {
            try {
                const id = row[0];
                if (!id) continue;
                const dto: GoodWbDto = {
                    id,
                    commission: Number(row[1]) || 0,
                    tariff: Number(row[2]) || 0,
                };
                if (row[3] !== '' && row[3] !== undefined) dto.minPrice = Number(row[3]);
                if (row[4] !== '' && row[4] !== undefined) dto.wbCategoriesId = Number(row[4]);
                this.goodService.setWbData(dto, null);
                updated++;
            } catch (e) {
                errors++;
                this.logger.error(`importWb row error: ${e.message}`);
            }
        }
        return { updated, errors };
    }

    async importAvitoFromXlsx(buffer: Buffer): Promise<{ updated: number; errors: number }> {
        let updated = 0,
            errors = 0;
        for (const row of await loadRows(buffer)) {
            try {
                const id = row[0];
                if (!id) continue;
                const dto: GoodAvitoDto = {
                    id,
                    goodsCode: row[1] || '',
                    coeff: Number(row[2]) || 0,
                    commission: Number(row[3]) || 0,
                };
                this.avitoStore.setAvitoData(dto, null);
                updated++;
            } catch (e) {
                errors++;
                this.logger.error(`importAvito row error: ${e.message}`);
            }
        }
        return { updated, errors };
    }

    async importPercentFromXlsx(buffer: Buffer): Promise<{ updated: number; errors: number }> {
        let updated = 0,
            errors = 0;
        for (const row of await loadRows(buffer)) {
            try {
                const offer_id = row[0];
                if (!offer_id) continue;
                const dto: GoodPercentDto = { offer_id };
                if (row[1] !== '' && row[1] !== undefined) dto.min_perc = Number(row[1]);
                if (row[2] !== '' && row[2] !== undefined) dto.perc = Number(row[2]);
                if (row[3] !== '' && row[3] !== undefined) dto.old_perc = Number(row[3]);
                if (row[4] !== '' && row[4] !== undefined) dto.adv_perc = Number(row[4]);
                if (row[5] !== '' && row[5] !== undefined) dto.packing_price = Number(row[5]);
                if (row[6] !== '' && row[6] !== undefined) dto.available_price = Number(row[6]);
                this.goodService.setPercents(dto, null);
                updated++;
            } catch (e) {
                errors++;
                this.logger.error(`importPercent row error: ${e.message}`);
            }
        }
        return { updated, errors };
    }
}
