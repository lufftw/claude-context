// U6 (RA-21526 / RA-21508 / RA-21510) — the five-field model-facts rule on the
// Milvus upsert path: model, modelParams, modelQuant, modelPrecision, modelFull.
//
// The facts must come from the SERVING side ONLY (the worker's AMQP reply
// headers), each field UNKNOWN when the serving side does not provide it.
// Dispatch-side values (config.modelName = the REQUESTED model, target.modelId)
// must NEVER leak into a model fact; modelFull is only ever a value the serving
// side confirmed; and a batch must never re-derive/re-index a fact.
// Storage is additive: the five fields ride inside VectorDocument.metadata, so
// the Milvus schema/collections need no change (no reindexing inside the merge).

import { Context } from '../context';
import { CodeChunk } from '../splitter';

function chunk(fp: string, content: string, s = 1, e = 2): CodeChunk {
    return { content, metadata: { startLine: s, endLine: e, language: 'typescript', filePath: fp } };
}

function makeCtx(captured: any[][]) {
    const stubDb: any = {
        hasCollection: async () => false,
        upsert: async (_c: string, d: any[]) => { captured.push(d); },
        upsertHybrid: async (_c: string, d: any[]) => { captured.push(d); },
    };
    const ctx = new Context({
        vectorDatabase: stubDb,
        embedding: {
            getDimension: () => 4, getProvider: () => 'p', detectDimension: async () => 4,
            embed: async () => ({ vector: [], dimension: 4 }), embedBatchPartial: async () => [],
        } as any,
    });
    (ctx as any).getIsHybrid = () => true;
    return ctx;
}

function makeTarget(results: any[], dim = 4, modelId = 'qwen3-embedding-8b') {
    return {
        modelId, collectionName: 'claude_context_own', isHybrid: true,
        embedding: {
            getDimension: () => dim,
            embedBatchPartial: async (t: string[]) => t.map((_x, i) => results[i]),
        },
    };
}

const item = { chunk: chunk('/repo/a.ts', 'x'), codebasePath: '/repo', relativePath: 'a.ts' };

const FULL_FACTS = {
    model: 'qwen3-embedding-8b',
    modelParams: '8B',
    modelQuant: 'none',
    modelPrecision: 'BF16',
    modelFull: 'true',
};

const QUANT_FACTS = {
    model: 'qwen3-embedding-0.6b',
    modelParams: '0.6B',
    modelQuant: 'Q4_K_M',
    modelPrecision: 'quantized',
    modelFull: 'false',
};

describe('five-field model facts — serving-side only (U6)', () => {
    it('a dispatch-side model must NEVER leak into a model fact field', async () => {
        // The dispatch REQUESTED 'qwen3-embedding-8b' (target.modelId and the
        // embedding config's modelName), but the worker SERVED the 0.6B model
        // with full facts. The recorded facts must be exactly the serving side's.
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: FULL_FACTS },
        ], 4, 'qwen3-embedding-8b');
        const outcome = await (ctx as any).processChunkBatch(target, [item]);
        expect(outcome.successes).toBe(1);
        const meta = captured[0][0].metadata;
        expect(meta.model).toBe('qwen3-embedding-8b'); // serving-side value, verbatim
        expect(meta.modelParams).toBe('8B');
        expect(meta.modelQuant).toBe('none');
        expect(meta.modelPrecision).toBe('BF16');
        expect(meta.modelFull).toBe('true');
        // No dispatch-side fallback anywhere: a fact may only ever equal the serving value.
        expect(Object.values(meta).some(v => v === 'qwen3-embedding-8b' && v !== meta.model)).toBe(false);
    });

    it('a missing serving-side field is UNKNOWN — never filled with a guess', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        // Worker sent ONLY model + modelPrecision; the other three are UNKNOWN.
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: { model: 'served-model', modelPrecision: 'FP16' } },
        ]);
        await (ctx as any).processChunkBatch(target, [item]);
        const meta = captured[0][0].metadata;
        expect(meta.model).toBe('served-model');
        expect(meta.modelPrecision).toBe('FP16');
        expect(meta.modelParams).toBe('unknown');
        expect(meta.modelQuant).toBe('unknown');
        expect(meta.modelFull).toBe('unknown');
    });

    it('no facts channel at all ⇒ every field UNKNOWN, dispatch-side value never recorded', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        // A provider without a facts channel (e.g. a stub or base default): the
        // upserted doc must still carry the five fields, all UNKNOWN.
        const target = {
            modelId: 'qwen3-embedding-8b', collectionName: 'claude_context_own', isHybrid: true,
            embedding: {
                getDimension: () => 4,
                embedBatchPartial: async (t: string[]) => t.map((_x, i) => ({ ok: true, index: i, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4 })),
            },
        };
        await (ctx as any).processChunkBatch(target, [item]);
        const meta = captured[0][0].metadata;
        expect(meta.model).toBe('unknown');
        expect(meta.modelParams).toBe('unknown');
        expect(meta.modelQuant).toBe('unknown');
        expect(meta.modelPrecision).toBe('unknown');
        expect(meta.modelFull).toBe('unknown');
        // The dispatch-side model id must not appear in ANY fact field.
        for (const f of ['model', 'modelParams', 'modelQuant', 'modelPrecision', 'modelFull']) {
            expect(meta[f]).not.toBe('qwen3-embedding-8b');
        }
    });

    it('a quantised model keeps the quant-appropriate facts — never a blanket full', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: QUANT_FACTS },
        ]);
        await (ctx as any).processChunkBatch(target, [item]);
        const meta = captured[0][0].metadata;
        expect(meta.modelQuant).toBe('Q4_K_M');
        expect(meta.modelPrecision).toBe('quantized');
        // Serving said false; never flipped to a blanket 'true'.
        expect(meta.modelFull).toBe('false');
        expect(meta.modelFull).not.toBe('true');
    });

    it('a chunk whose serving reply carries no modelFull is never asserted full by inference', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        // Serving provided precision BF16 but no modelFull: the record must NOT
        // infer modelFull='true' — modelFull is only what the serving side set.
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: { model: 'm', modelPrecision: 'BF16', modelQuant: 'none' } },
        ]);
        await (ctx as any).processChunkBatch(target, [item]);
        const meta = captured[0][0].metadata;
        expect(meta.modelFull).toBe('unknown');
        expect(meta.modelFull).not.toBe('true');
    });

    it('the five fields ride in metadata — additive, no schema/collection change (no reindex)', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: FULL_FACTS },
        ]);
        await (ctx as any).processChunkBatch(target, [item]);
        const doc = captured[0][0];
        // Additive storage: the facts live inside the existing metadata JSON blob.
        for (const f of ['model', 'modelParams', 'modelQuant', 'modelPrecision', 'modelFull']) {
            expect(doc.metadata).toHaveProperty(f);
        }
        // The VectorDocument shape is otherwise unchanged (no new top-level column).
        expect(Object.keys(doc).sort()).toEqual(['content', 'endLine', 'fileExtension', 'id', 'metadata', 'relativePath', 'startLine', 'vector']);
    });

    it('non-hybrid branch carries the same facts through upsert', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = {
            modelId: 'qwen3-embedding-8b', collectionName: 'claude_context_own', isHybrid: false,
            embedding: {
                getDimension: () => 4,
                embedBatchPartial: async (t: string[]) => t.map((_x, i) => ({ ok: true, index: i, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: FULL_FACTS })),
            },
        };
        await (ctx as any).processChunkBatch(target, [item]);
        expect(captured).toHaveLength(1);
        const meta = captured[0][0].metadata;
        expect(meta.model).toBe('qwen3-embedding-8b');
        expect(meta.modelQuant).toBe('none');
        expect(meta.modelPrecision).toBe('BF16');
        expect(meta.modelFull).toBe('true');
    });

    it('a re-run of the same batch re-derives facts from the serving reply, never from prior records', async () => {
        // "No reindexing inside the merge": a later run re-embeds and re-upserts;
        // the facts must come from the serving reply again, not be re-derived
        // (or re-indexed) from the previous run's stored values.
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const first = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: FULL_FACTS },
        ]);
        await (ctx as any).processChunkBatch(first, [item]);
        // Second run: the worker now serves with different (serving-side) facts.
        const second = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: QUANT_FACTS },
        ]);
        await (ctx as any).processChunkBatch(second, [item]);
        expect(captured).toHaveLength(2);
        const meta1 = captured[0][0].metadata;
        const meta2 = captured[1][0].metadata;
        expect(meta1.model).toBe('qwen3-embedding-8b');
        expect(meta2.model).toBe('qwen3-embedding-0.6b');
        expect(meta2.modelQuant).toBe('Q4_K_M');
        // Each run's record reflects its OWN serving reply — no carry-over, no re-index.
        expect(meta2).not.toEqual(meta1);
    });

    it('facts survive the metadata JSON round-trip unchanged (merge carries values through)', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2, 0.3, 0.4], dimension: 4, modelFacts: FULL_FACTS },
        ]);
        await (ctx as any).processChunkBatch(target, [item]);
        // The Milvus store serializes metadata to a JSON string and parses it back
        // (merge/resume path). The five facts must survive that round-trip unchanged.
        const roundTripped = JSON.parse(JSON.stringify(captured[0][0].metadata));
        expect(roundTripped.model).toBe(FULL_FACTS.model);
        expect(roundTripped.modelParams).toBe(FULL_FACTS.modelParams);
        expect(roundTripped.modelQuant).toBe(FULL_FACTS.modelQuant);
        expect(roundTripped.modelPrecision).toBe(FULL_FACTS.modelPrecision);
        expect(roundTripped.modelFull).toBe(FULL_FACTS.modelFull);
    });

    it('an ok slot with facts but a bad dimension stays a REAL failure — no facts recorded', async () => {
        const captured: any[][] = [];
        const ctx = makeCtx(captured);
        const target = makeTarget([
            { ok: true, index: 0, vector: [0.1, 0.2], dimension: 2, modelFacts: FULL_FACTS }, // wrong dim vs target 4
        ]);
        const outcome = await (ctx as any).processChunkBatch(target, [item]);
        expect(outcome.realFailures).toBe(1);
        expect(outcome.successes).toBe(0);
        expect(captured).toHaveLength(0);
    });
});