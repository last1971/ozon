import { Logger } from '@nestjs/common';
import { logRepeated } from './log-repeated';

describe('Сводки повторяющихся сообщений', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    it('из 10 000 сообщений сразу пишет первое и через полчаса одну сводку с тремя примерами', () => {
        const logger = new Logger('log-test');
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
        for (let i = 1; i <= 10_000; i++) logRepeated(logger, 'Доставка', String(i), 'warn');
        expect(warn.mock.calls).toEqual([['Доставка — 1']]);
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(30 * 60_000);
        expect(warn.mock.calls[1]).toEqual(['Доставка — ещё 9999 за 30 мин. Примеры: 2, 3, 4']);
        expect(warn).toHaveBeenCalledTimes(2);
        logRepeated(logger, 'Доставка', 'следующий', 'warn');
        expect(warn).toHaveBeenLastCalledWith('Доставка — следующий');
    });

    it('различает источники, причины и уровни, не дублирует одиночные записи и ограничивает размер', () => {
        const first = new Logger('first');
        const second = new Logger('second');
        const warn = jest.spyOn(first, 'warn').mockImplementation(() => {});
        const log = jest.spyOn(first, 'log').mockImplementation(() => {});
        const other = jest.spyOn(second, 'log').mockImplementation(() => {});
        logRepeated(first, 'A', '1');
        logRepeated(first, 'A', '2', 'warn');
        logRepeated(second, 'A', '3');
        logRepeated(first, 'B', '4\n' + 'x'.repeat(10000));
        jest.advanceTimersByTime(30 * 60_000);
        expect(log).toHaveBeenCalledTimes(2);
        expect(log.mock.calls[1][0]).not.toContain('\n');
        expect(log.mock.calls[1][0].length).toBeLessThan(140);
        expect(warn.mock.calls).toEqual([['A — 2']]);
        expect(other.mock.calls).toEqual([['A — 3']]);
    });
});
