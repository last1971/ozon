import { Logger } from '@nestjs/common';
import { AsyncResource } from 'async_hooks';

const windowMs = 30 * 60_000;
const windows = new WeakMap<Logger, Map<string, { repeats: number; examples: string[] }>>();
// Таймер не должен удерживать контекст фонового задания с его товарами и результатами.
const timerScope = new AsyncResource('log-summary');

/** Только для однотипных событий. Первое видим сразу, затем — число повторов и до трёх примеров. */
export function logRepeated(logger: Logger, topic: string, detail: string, level: 'log' | 'warn' = 'log'): void {
    let groups = windows.get(logger);
    if (!groups) {
        groups = new Map();
        windows.set(logger, groups);
    }
    const key = `${level}:${topic}`;
    const example = String(detail).slice(0, 120).replace(/\s+/g, ' ');
    const group = groups.get(key);
    if (group) {
        group.repeats++;
        if (group.examples.length < 3 && !group.examples.includes(example)) group.examples.push(example);
        return;
    }

    logger[level](`${topic} — ${example}`);
    if (groups.size >= 64) return;
    const entry = { repeats: 0, examples: [] as string[] };
    groups.set(key, entry);
    timerScope.runInAsyncScope(() => {
        setTimeout(() => {
            groups.delete(key);
            if (entry.repeats) {
                logger[level](`${topic} — ещё ${entry.repeats} за 30 мин. Примеры: ${entry.examples.join(', ')}`);
            }
        }, windowMs).unref?.();
    });
}
