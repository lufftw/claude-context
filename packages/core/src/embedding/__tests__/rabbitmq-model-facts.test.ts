// U6 (RA-21526 / RA-21508 / RA-21510) — the serving-side five-field model facts
// must travel from the worker's AMQP reply HEADERS to the indexer through the
// embedding provider's per-item results:
//   model, modelParams, modelQuant, modelPrecision, modelFull (all strings).
// The dispatch side (config.modelName — the REQUESTED model) must NEVER be
// substituted for a serving-side fact. A reply without headers yields no facts
// channel at all (downstream records UNKNOWN), never a guessed value.

import { RabbitMQEmbedding } from '../rabbitmq-embedding';

// ── Hermetic fake amqplib (same shape as rabbitmq-embedding.test.ts) ──────

function makeHarness() {
    const publishedTasks: any[] = [];
    let consumeCallback: ((msg: any) => void) | null = null;
    const replyQueueName = 'amq.gen-fake-reply';

    const noopEmitter = () => { /* on() handler — ignored in tests */ };

    const publishCh: any = {
        on: noopEmitter,
        publish: (_exchange: string, _queue: string, buffer: Buffer, _opts: any, cb?: (err: any) => void) => {
            publishedTasks.push(JSON.parse(buffer.toString('utf8')));
            if (cb) cb(null);
            return true;
        },
        close: async () => { /* noop */ },
    };

    const replyCh: any = {
        on: noopEmitter,
        assertQueue: async () => ({ queue: replyQueueName }),
        consume: async (_queue: string, cb: (msg: any) => void) => {
            consumeCallback = cb;
            return { consumerTag: 'fake-tag' };
        },
        close: async () => { /* noop */ },
    };

    const conn: any = {
        on: noopEmitter,
        createConfirmChannel: async () => publishCh,
        createChannel: async () => replyCh,
        close: async () => { /* noop */ },
    };

    const connectFn = (async () => conn) as any;

    return {
        connectFn,
        publishedTasks,
        lastTaskId: () => publishedTasks[publishedTasks.length - 1]?.id,
        // Deliver a reply with AMQP message properties (headers live on
        // msg.properties.headers per the U1 worker contract).
        deliverWithHeaders: (taskId: string, reply: any, headers: Record<string, string>) => {
            if (!consumeCallback) throw new Error('consumer not registered yet');
            const content = Buffer.from(JSON.stringify({ taskId, ...reply }));
            consumeCallback({ content, properties: { headers } });
        },
        deliver: (taskId: string, reply: any) => {
            if (!consumeCallback) throw new Error('consumer not registered yet');
            const content = Buffer.from(JSON.stringify({ taskId, ...reply }));
            consumeCallback({ content });
        },
    };
}

function makeVector(dim: number): number[] {
    const v = new Array(dim).fill(0);
    v[0] = 1;
    return v;
}

const DIM = 8;
const FULL_HEADERS = {
    model: 'qwen3-embedding-8b',
    modelParams: '8B',
    modelQuant: 'none',
    modelPrecision: 'BF16',
    modelFull: 'true',
};

describe('U6 — serving-side model facts from reply headers', () => {
    it('embedBatchPartial carries the five facts verbatim from reply headers', async () => {
        const h = makeHarness();
        const e = new RabbitMQEmbedding({
            url: 'amqp://x', queue: 'q', modelName: 'DISPATCH-REQUESTED-NAME', dimension: DIM,
            maxRetries: 0, connectFn: h.connectFn,
        });
        const p = e.embedBatchPartial(['hello']);
        await new Promise((r) => setImmediate(r));
        h.deliverWithHeaders(h.lastTaskId(), { success: true, content: JSON.stringify([makeVector(DIM)]) }, FULL_HEADERS);
        const results = await p;
        expect(results).toHaveLength(1);
        const r0 = results[0] as any;
        expect(r0.ok).toBe(true);
        // Verbatim serving-side facts — and NOT the dispatch-side modelName.
        expect(r0.modelFacts).toEqual(FULL_HEADERS);
        expect(r0.modelFacts.model).not.toBe('DISPATCH-REQUESTED-NAME');
    });

    it('a quantised reply keeps modelQuant/modelFull exactly as served (never blanket full)', async () => {
        const h = makeHarness();
        const e = new RabbitMQEmbedding({
            url: 'amqp://x', queue: 'q', modelName: 'm', dimension: DIM,
            maxRetries: 0, connectFn: h.connectFn,
        });
        const quantHeaders = {
            model: 'qwen3-embedding-0.6b',
            modelParams: '0.6B',
            modelQuant: 'Q4_K_M',
            modelPrecision: 'quantized',
            modelFull: 'false',
        };
        const p = e.embedBatchPartial(['hello']);
        await new Promise((r) => setImmediate(r));
        h.deliverWithHeaders(h.lastTaskId(), { success: true, content: JSON.stringify([makeVector(DIM)]) }, quantHeaders);
        const results = await p;
        expect((results[0] as any).modelFacts).toEqual(quantHeaders);
    });

    it('partial header sets pass through verbatim — no field is invented', async () => {
        const h = makeHarness();
        const e = new RabbitMQEmbedding({
            url: 'amqp://x', queue: 'q', modelName: 'm', dimension: DIM,
            maxRetries: 0, connectFn: h.connectFn,
        });
        const p = e.embedBatchPartial(['hello']);
        await new Promise((r) => setImmediate(r));
        h.deliverWithHeaders(h.lastTaskId(), { success: true, content: JSON.stringify([makeVector(DIM)]) }, { model: 'served', modelPrecision: 'FP16' });
        const results = await p;
        expect((results[0] as any).modelFacts).toEqual({ model: 'served', modelPrecision: 'FP16' });
    });

    it('a reply without headers yields no facts channel (never dispatch-side facts)', async () => {
        const h = makeHarness();
        const e = new RabbitMQEmbedding({
            url: 'amqp://x', queue: 'q', modelName: 'DISPATCH-REQUESTED-NAME', dimension: DIM,
            maxRetries: 0, connectFn: h.connectFn,
        });
        const p = e.embedBatchPartial(['hello']);
        await new Promise((r) => setImmediate(r));
        // Old-style reply: no properties/headers at all.
        h.deliver(h.lastTaskId(), { success: true, content: JSON.stringify([makeVector(DIM)]) });
        const results = await p;
        const r0 = results[0] as any;
        expect(r0.ok).toBe(true);
        expect(r0.modelFacts).toBeUndefined();
    });

    it('facts are not recorded on a failed slot', async () => {
        const h = makeHarness();
        const e = new RabbitMQEmbedding({
            url: 'amqp://x', queue: 'q', modelName: 'm', dimension: DIM,
            maxRetries: 0, connectFn: h.connectFn,
        });
        const p = e.embedBatchPartial(['hello']);
        await new Promise((r) => setImmediate(r));
        h.deliverWithHeaders(h.lastTaskId(), { success: false, error: 'boom' }, FULL_HEADERS);
        const results = await p;
        expect(results[0].ok).toBe(false);
        expect((results[0] as any).modelFacts).toBeUndefined();
    });
});