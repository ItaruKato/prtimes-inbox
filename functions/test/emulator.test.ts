/**
 * Firestore エミュレーターでの結合テスト（エミュレーターがないときは飛ばす）。
 * 実行: リポジトリのルートで
 *   npx -y firebase-tools@14.11.0 emulators:exec --only firestore "cd functions && npx vitest run test/emulator.test.ts"
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type Anthropic from '@anthropic-ai/sdk';
import { APIConnectionTimeoutError } from '@anthropic-ai/sdk';
import { store } from '../src/collect';
import { enrich } from '../src/enrich';
import { backfill, BACKFILL_FROM } from '../src/backfill';
import { cleanup } from '../src/cleanup';
import { archivePast, profileSweep } from '../src/company';

const ARCHIVE_FROM = '2025-11-01T00:00:00+09:00';
import { runJobs } from '../src/jobs';
import { GbizHttpError, gbizSweep } from '../src/gbiz';
import { BUCKET_MAX_BYTES, BUCKET_MAX_INDEX, BUCKET_TARGET_BYTES, docSize, indexEntries, LEAD_MAX } from '../src/buckets';
import type { RawItem } from '../src/parse';
import type { Article } from '../src/types';
import { bigArticle } from './helpers';

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = 'prtimes-inbox';
let db: Firestore;

async function clear() {
  await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
}

/** 画面と同じ読み方（全ドキュメントの items を記事IDでまとめる） */
async function readAll(): Promise<{ docs: { id: string; bytes: number; index: number; count: number }[]; items: Map<string, Article>; dup: number }> {
  const snap = await db.collection('buckets').get();
  const items = new Map<string, Article>();
  let dup = 0;
  const docs = snap.docs.map((d) => {
    const data = d.data();
    const its = (data.items ?? {}) as Record<string, Article>;
    for (const [id, a] of Object.entries(its)) {
      if (items.has(id)) dup++;
      items.set(id, a);
    }
    return { id: d.id, bytes: docSize(d.id, data), index: indexEntries(data), count: Object.keys(its).length };
  });
  return { docs, items, dup };
}

const toRaw = (a: Article): RawItem => ({
  id: a.id,
  url: a.url,
  title: a.title,
  company: a.company,
  publishedAt: a.publishedAt,
  lead: a.lead,
  keywords: a.keywords,
  ticker: a.ticker,
});
const noFetch = async (url: string): Promise<string> => {
  throw new Error(`unexpected fetch ${url}`);
};

/** Claude の代わり。判定は全件「高」、要約は上限いっぱいの長さ */
function fakeClient(opts: { judge?: (lines: { id: string; title: string }[]) => unknown; summaryDelayMs?: number } = {}) {
  const calls = { judge: 0, summary: 0 };
  const client = {
    messages: {
      parse: async (req: { messages: { content: string }[] }) => {
        calls.judge++;
        const lines = req.messages[0].content.split('\n').slice(1).map((l) => JSON.parse(l));
        if (opts.judge) return opts.judge(lines);
        return {
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0 },
          parsed_output: { results: lines.map((x: { id: string }) => ({ id: x.id, score: 'high', tags: ['fund'], reason: '資金調達', exclude: '' })) },
        };
      },
    },
    beta: {
      messages: {
        parse: async () => {
          calls.summary++;
          if (opts.summaryDelayMs) await new Promise((r) => setTimeout(r, opts.summaryDelayMs));
          return {
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 50 },
            parsed_output: {
              summary: 'う'.repeat(1000),
              points: Array.from({ length: 12 }, () => ({ label: 'え'.repeat(50), value: 'お'.repeat(300) })),
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, calls };
}

describe.skipIf(!HOST)('Firestore エミュレーター', () => {
  beforeAll(() => {
    if (!getApps().length) initializeApp({ projectId: PROJECT });
    db = getFirestore();
  });
  beforeEach(clear);

  it('サイズの見積もりがエミュレーターの 1 MiB 上限と合っている', async () => {
    const mk = (n: number) => ({ items: { x: { lead: 'a'.repeat(n) } } });
    const base = docSize('cal', mk(0));
    const okLen = 1_048_576 - base - 200;
    await db.collection('buckets').doc('cal').set(mk(okLen)); // 上限の少し手前は書ける
    let failed = false;
    try {
      await db.collection('buckets').doc('cal2').set(mk(1_048_576 - base + 200)); // 少し超えると書けない
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  it('混む1時間（700件・長い冒頭文）を分けて保存し、2回目は重複しない', async () => {
    const hour = '2026110910';
    const arts = Array.from({ length: 700 }, (_, i) => bigArticle(i, hour, 300));
    const r1 = await store({ db, get: noFetch, now: () => new Date('2026-11-09T01:05:00Z') }, arts.map(toRaw), 'collector');
    expect(r1.added).toBe(700);
    let all = await readAll();
    expect(all.items.size).toBe(700);
    expect(all.dup).toBe(0);
    expect(all.docs.length).toBeGreaterThan(1);
    for (const d of all.docs) {
      expect(d.id.slice(0, 10)).toBe(hour);
      expect(d.bytes).toBeLessThanOrEqual(BUCKET_TARGET_BYTES);
    }
    const one = all.items.get(arts[0].id)!;
    expect(one.lead.length).toBe(LEAD_MAX);
    expect(one.keywords.length).toBe(8);

    // 同じ記事をもう一度：続きのドキュメントにある記事も保存済みとして飛ばす
    const r2 = await store({ db, get: noFetch }, arts.map(toRaw), 'collector');
    expect(r2).toMatchObject({ added: 0, updated: 0 });

    // さらに 300 件（重複 100 件を含む）
    const more = Array.from({ length: 300 }, (_, i) => bigArticle(600 + i, hour, 300));
    const r3 = await store({ db, get: noFetch }, more.map(toRaw), 'collector');
    expect(r3.added).toBe(200);
    all = await readAll();
    expect(all.items.size).toBe(900);
    expect(all.dup).toBe(0);
    for (const d of all.docs) expect(d.bytes).toBeLessThanOrEqual(BUCKET_TARGET_BYTES);

    // 会社名が空の記事は後の回で更新される。その間に Claude が書いた判定は上書きしない
    const lone: RawItem = { ...toRaw(bigArticle(0, hour)), id: '000099999.000099999', url: 'https://prtimes.jp/main/html/rd/p/000099999.000099999.html', company: '' };
    await store({ db, get: async () => '<html></html>', sleep: async () => {} }, [lone], 'collector');
    const snapAll = await db.collection('buckets').get();
    const holder = snapAll.docs.find((d) => d.data().items?.[lone.id])!;
    expect(holder.data().items[lone.id].company).toBe('');
    await holder.ref.set({ items: { [lone.id]: { ai: { score: 'high', by: 'claude-haiku-5-5', reason: 'x', tags: [] } } } }, { merge: true });
    const r4 = await store({ db, get: noFetch }, [{ ...lone, company: '会社X' }], 'collector');
    expect(r4).toMatchObject({ added: 0, updated: 1 });
    const after = (await readAll()).items.get(lone.id)!;
    expect(after.company).toBe('会社X');
    expect(after.ai?.by).toBe('claude-haiku-5-5');
  }, 120_000);

  it('配信時刻が後から変わった記事は、保存済みの記事として扱う（重複させない）', async () => {
    const a = toRaw(bigArticle(1, '2026110910'));
    expect((await store({ db, get: noFetch }, [a], 'collector')).added).toBe(1);
    // 同じ日の別の時間・次の日に、新しい時刻でもう一度届く
    for (const p of ['2026-11-09T16:10:00+09:00', '2026-11-10T04:10:00+09:00'])
      expect(await store({ db, get: noFetch }, [{ ...a, publishedAt: p }], 'collector')).toMatchObject({ added: 0, updated: 0 });
    const all = await readAll();
    expect(all.dup).toBe(0);
    expect(all.items.get(a.id)!.publishedAt).toBe(a.publishedAt);
    const days = (await db.collection('days').get()).docs.filter((d) => d.data().items?.[a.id]);
    expect(days.map((d) => d.id)).toEqual(['20261109-1']);
  });

  it('会社の記事一覧にだけある古い記事は、一度だけ新しい記事として保存する', async () => {
    const a = toRaw(bigArticle(2, '2026110910'));
    const cid = String(parseInt(a.id.split('.')[1], 10));
    await db.collection('companyArticles').doc(cid).set({ a: { [a.id]: { t: a.title, p: '2025-03-01T10:00:00+09:00' } } });
    expect((await store({ db, get: noFetch }, [a], 'collector')).added).toBe(1);
    expect((await store({ db, get: noFetch }, [{ ...a, publishedAt: '2026-11-10T04:10:00+09:00' }], 'collector')).added).toBe(0);
    expect((await readAll()).dup).toBe(0);
  });

  it('一覧から取り込んだ冒頭文なしの記事が多い時間（索引の項目数）も分ける', async () => {
    const hour = '2026110911';
    const arts = Array.from({ length: 1600 }, (_, i) => ({ ...bigArticle(i, hour, 0), keywords: [] }));
    await store({ db, get: noFetch }, arts.map(toRaw), 'backfillStore');
    const all = await readAll();
    expect(all.items.size).toBe(1600);
    for (const d of all.docs) expect(d.index).toBeLessThanOrEqual(BUCKET_MAX_INDEX);
    expect(all.docs.length).toBeGreaterThan(1);
  }, 120_000);

  it('要約で 1 MiB に近づくドキュメントは、要約した記事を続きのドキュメントへ移す', async () => {
    // 古い作り（分割前）で大きくなったドキュメントを再現：Claude 判定済み「高」・要約なし
    const hour = jstHourAgo(2);
    const items: Record<string, Article> = {};
    let n = 0;
    for (; docSize(hour, { items, updatedAt: 'x' }) < 880_000; n++) {
      const a = bigArticle(n, hour, 300);
      items[a.id] = { ...a, ai: { score: 'high', reason: '資金調達', tags: ['fund'], by: 'claude-haiku-5-5' } };
    }
    await db.collection('buckets').doc(hour).set({ items, updatedAt: 'x' });
    const { client, calls } = fakeClient();
    const r = (await enrich({ db, client, get: async () => '<div id="press-release-body"><p>本文</p></div>' })) as Record<string, unknown>;
    expect(calls.summary).toBe(60);
    expect(r.summarized).toBe(60);
    expect(r.moved).toBeGreaterThan(0);
    const all = await readAll();
    expect(all.items.size).toBe(n);
    expect(all.dup).toBe(0);
    for (const d of all.docs) expect(d.bytes).toBeLessThanOrEqual(BUCKET_MAX_BYTES);
    const withSummary = [...all.items.values()].filter((a) => a.ai?.summary);
    expect(withSummary.length).toBe(60);
    // 長すぎる要約は切り詰める
    expect(withSummary[0].ai!.summary!.length).toBe(400);
    expect(withSummary[0].ai!.points!.length).toBe(8);
    // 移した記事も記事の項目がそろっている
    for (const a of withSummary) expect(a.title && a.url && a.publishedAt).toBeTruthy();
  }, 120_000);

  it('利用上限（429）に当たったら、その回は判定のリクエストを送り続けない', async () => {
    const hour = jstHourAgo(1);
    const arts = Array.from({ length: 400 }, (_, i) => bigArticle(i, hour, 100));
    await store({ db, get: noFetch }, arts.map(toRaw), 'collector');
    const { client, calls } = fakeClient({
      judge: () => {
        throw Object.assign(new Error('429 rate_limit_error'), { status: 429 });
      },
    });
    const r = (await enrich({ db, client })) as Record<string, unknown>;
    expect(calls.judge).toBeLessThanOrEqual(2);
    expect(r).toMatchObject({ judged: 0, judgeStoppedBy: 'rateLimit', backlog: 400 });
    const meta = (await db.doc('meta/ai').get()).data()!;
    expect(meta.judgeErrors).toBeGreaterThan(0);
    // 失敗した記事はルール判定のまま（次の回にやり直す）
    expect([...(await readAll()).items.values()].every((a) => a.ai?.by.startsWith('rule'))).toBe(true);
  }, 120_000);

  it('応答がない（通信エラー）ときは、件数を分けて送り直さず、その回は送らない', async () => {
    const hour = jstHourAgo(1);
    await store({ db, get: noFetch }, Array.from({ length: 200 }, (_, i) => toRaw(bigArticle(i, hour, 50))), 'collector');
    const { client, calls } = fakeClient({
      judge: () => {
        throw new APIConnectionTimeoutError();
      },
    });
    const r = (await enrich({ db, client })) as Record<string, unknown>;
    expect(calls.judge).toBeLessThanOrEqual(2);
    expect(r).toMatchObject({ judged: 0, judgeStoppedBy: 'connection', backlog: 200 });
  }, 120_000);

  it('断られた記事だけを切り分け、残りは判定する。断られた記事は次から送らない', async () => {
    const hour = jstHourAgo(1);
    const arts = Array.from({ length: 40 }, (_, i) => bigArticle(i, hour, 50));
    arts[17] = { ...arts[17], title: 'BAD ' + arts[17].title };
    await store({ db, get: noFetch }, arts.map(toRaw), 'collector');
    const judge = (lines: { id: string; title: string }[]) =>
      lines.some((l) => l.title.startsWith('BAD'))
        ? { stop_reason: 'refusal', usage: { input_tokens: 10, output_tokens: 0 }, parsed_output: null }
        : {
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 10 },
            parsed_output: { results: lines.map((x) => ({ id: x.id, score: 'low', tags: [], reason: '該当なし', exclude: '' })) },
          };
    const f1 = fakeClient({ judge });
    const r1 = (await enrich({ db, client: f1.client })) as Record<string, unknown>;
    expect(r1).toMatchObject({ judged: 39, refused: 1, backlog: 0 });
    const bad = (await readAll()).items.get(arts[17].id)!;
    expect(bad.ai).toMatchObject({ by: 'rule-v0', skipped: 'refusal' });
    const f2 = fakeClient({ judge });
    await enrich({ db, client: f2.client });
    expect(f2.calls.judge).toBe(0);
  }, 120_000);

  it('同時に2回起動されても、判定・要約は1回分だけ', async () => {
    const hour = jstHourAgo(1);
    await store({ db, get: noFetch }, Array.from({ length: 50 }, (_, i) => toRaw(bigArticle(i, hour, 50))), 'collector');
    const f = fakeClient({ summaryDelayMs: 300 });
    const first = enrich({ db, client: f.client, get: async () => '' });
    // 1回目が鍵を取ってから2回目を起動する
    while (!(await db.doc('locks/enrich').get()).exists) await new Promise((r) => setTimeout(r, 20));
    const second = await enrich({ db, client: f.client, get: async () => '' });
    expect(second).toEqual({ skipped: true });
    await first;
    expect(f.calls.judge).toBe(2); // 50件 = 40 + 10
    expect(f.calls.summary).toBe(50);
    // 終わったら鍵は外れている
    expect((await db.doc('locks/enrich').get()).exists).toBe(false);
  }, 120_000);

  it('さかのぼり取得：途中で空のページが来ても終わりにせず、BACKFILL_FROM を越えたら終わる', async () => {
    const page = (items: { id: string; t: string }[], next: string | null) =>
      items
        .map(
          (x) =>
            `<article class="list-article"><a href="/main/html/rd/p/${x.id}.html"><h3 class="t">記事${x.id}</h3></a>` +
            `<time datetime="${x.t}"></time><a class="list-article__company-name-link" href="#">会社${x.id}</a></article>`,
        )
        .join('') + (next ? `<a href="/main/html/newarrival?pagination_cursor=${next}" class="list-article__more-link">もっと見る</a>` : '');
    const pages: Record<string, string> = {
      first: page([{ id: '000000001.000000001', t: '2026-11-08T10:00:00+0900' }], '111_1'),
      '111_1': '<html>メンテナンス中</html>',
    };
    const get = async (url: string) => {
      const c = url.match(/pagination_cursor=([0-9_]+)/)?.[1] ?? 'first';
      if (c === '222_2') throw new Error(`${url} -> HTTP 503`);
      return pages[c];
    };
    const r1 = await backfill({ db, get, sleep: async () => {} });
    expect(r1).toMatchObject({ done: false, pages: 2, stored: 1 });
    let st = (await db.doc('meta/backfill').get()).data()!;
    expect(st).toMatchObject({ done: false, cursor: '111_1' });
    expect(st.lastError).toContain('記事がありません');

    // 同じカーソルから続ける。取得エラーでも読めたところまでは保存する
    pages['111_1'] = page([{ id: '000000002.000000001', t: '2026-11-05T10:00:00+0900' }], '222_2');
    const r2 = await backfill({ db, get, sleep: async () => {} });
    expect(r2).toMatchObject({ done: false, pages: 1, stored: 1 });
    st = (await db.doc('meta/backfill').get()).data()!;
    expect(st.cursor).toBe('222_2');
    expect(st.lastError).toContain('HTTP 503');

    pages['222_2'] = page(
      [
        { id: '000000003.000000001', t: '2026-09-01T00:30:00+0900' },
        { id: '000000004.000000001', t: '2026-08-31T23:50:00+0900' },
      ],
      '333_3',
    );
    const get2 = async (url: string) => pages[url.match(/pagination_cursor=([0-9_]+)/)?.[1] ?? 'first'];
    const r3 = await backfill({ db, get: get2, sleep: async () => {} });
    expect(r3).toMatchObject({ done: true, stored: 1 });
    st = (await db.doc('meta/backfill').get()).data()!;
    expect(st).toMatchObject({ done: true, from: BACKFILL_FROM, lastError: null });
    expect((await readAll()).items.size).toBe(3);
    // 終わった後は何もしない
    expect(await backfill({ db, get: noFetch })).toMatchObject({ done: true, pages: 0 });
  }, 120_000);

  it('さかのぼる日を古くしたら、前回たどり着いた日の続きから読む', async () => {
    await db.doc('meta/backfill').set({ from: '2026-10-01T00:00:00+09:00', done: true, cursor: 'x', pages: 900, items: 30000 });
    const seen: string[] = [];
    const get = async (url: string) => {
      seen.push(url.match(/pagination_cursor=([0-9_]+)/)?.[1] ?? 'first');
      return (
        `<article class="list-article"><a href="/main/html/rd/p/000000009.000000003.html"><h3 class="t">記事</h3></a>` +
        `<time datetime="2026-08-31T23:00:00+0900"></time><a class="list-article__company-name-link" href="#">会社</a></article>`
      );
    };
    const r = await backfill({ db, get, sleep: async () => {} });
    expect(seen).toEqual([`${Math.floor(new Date('2026-10-01T00:00:00+09:00').getTime() / 1000)}_9999999`]);
    expect(r).toMatchObject({ done: true });
    expect((await db.doc('meta/backfill').get()).data()).toMatchObject({ from: BACKFILL_FROM, done: true, pages: 901 });
    // 前回が途中なら、同じカーソルから続ける
    await db.doc('meta/backfill').set({ from: '2026-10-01T00:00:00+09:00', done: false, cursor: '777_7', pages: 3, items: 9 });
    seen.length = 0;
    await backfill({ db, get, sleep: async () => {} });
    expect(seen).toEqual(['777_7']);
  }, 60_000);

  it('会社の台帳：1日ずつさかのぼって会社ごとの記事一覧を作り、新しい会社の企業情報を読む', async () => {
    const page = (items: { id: string; t: string }[], next: string | null) =>
      items
        .map(
          (x) =>
            `<article class="list-article"><a href="/main/html/rd/p/${x.id}.html"><h3 class="t">記事${x.id}</h3></a>` +
            `<time datetime="${x.t}"></time><a class="list-article__company-name-link" href="#">会社${x.id.split('.')[1]}</a></article>`,
        )
        .join('') + (next ? `<a href="/main/html/newarrival?pagination_cursor=${next}" class="list-article__more-link">もっと見る</a>` : '');
    const end2 = Math.floor(new Date('2025-11-03T00:00:00+09:00').getTime() / 1000);
    const end1 = Math.floor(new Date('2025-11-02T00:00:00+09:00').getTime() / 1000);
    const pages: Record<string, string> = {
      [`${end2}_9999999`]: page(
        [
          { id: '000000010.000000007', t: '2025-11-02T20:00:00+0900' },
          { id: '000000011.000000008', t: '2025-11-02T10:00:00+0900' },
        ],
        '500_1',
      ),
      '500_1': page(
        [
          { id: '000000012.000000007', t: '2025-11-02T01:00:00+0900' },
          { id: '000000013.000000009', t: '2025-11-01T23:00:00+0900' },
        ],
        '500_2',
      ),
      [`${end1}_9999999`]: page(
        [
          { id: '000000013.000000009', t: '2025-11-01T23:00:00+0900' },
          { id: '000000014.000000009', t: '2025-10-31T22:00:00+0900' },
        ],
        '500_3',
      ),
    };
    const get = async (url: string) => {
      const c = url.match(/pagination_cursor=([0-9_]+)/)?.[1] ?? '';
      if (!(c in pages)) throw new Error(`unexpected ${url}`);
      return pages[c];
    };
    await db.doc('meta/archive').set({ from: ARCHIVE_FROM, day: '2025-11-02' });
    await db.doc('companies/8').set({ name: '会社000000008', profile: { phone: '03' }, profileAt: '2026-11-01T00:00:00Z' });
    const r = await archivePast({ db, get, sleep: async () => {}, from: ARCHIVE_FROM });
    expect(r).toMatchObject({ done: true, pages: 3, items: 4 });
    const a7 = (await db.doc('companyArticles/7').get()).data()!;
    expect(Object.keys(a7.a).sort()).toEqual(['000000010.000000007', '000000012.000000007']);
    expect(a7.name).toBe('会社000000007');
    const a9 = (await db.doc('companyArticles/9').get()).data()!;
    expect(Object.keys(a9.a)).toEqual(['000000013.000000009']); // 10/31 の記事は範囲外
    // 台帳にない会社だけ企業情報の読み込み待ちに並ぶ
    expect((await db.collection('profileQueue').get()).docs.map((d) => d.id).sort()).toEqual(['7', '9']);
    expect((await db.doc('companies/8').get()).data()!.profile).toEqual({ phone: '03' });
    expect(await archivePast({ db, get: noFetch, from: ARCHIVE_FROM })).toMatchObject({ done: true, pages: 0 });

    const info = '<dl><dt>業種</dt><dd>情報通信</dd><dt>本社所在地</dt><dd>東京都</dd><dt>電話番号</dt><dd>03-0000-0000</dd></dl>';
    const p = await profileSweep({ db, get: async () => info, sleep: async () => {} });
    expect(p).toMatchObject({ done: 2, left: 0 });
    expect((await db.doc('companies/7').get()).data()).toMatchObject({ name: '会社000000007', profile: { industry: '情報通信', phone: '03-0000-0000' } });
  }, 120_000);

  it('取得：新しい会社の記事ページから企業情報も入れ、会社ごとの記事一覧に足す', async () => {
    const raw: RawItem = {
      id: '000000001.000000042',
      url: 'https://prtimes.jp/main/html/rd/p/000000001.000000042.html',
      title: 'テスト',
      publishedAt: '2026-11-10T10:00:00+09:00',
    };
    const html =
      '<script type="application/ld+json">{"@type":"NewsArticle","author":{"name":"株式会社テスト"},"articleSection":"経営情報"}</script><dl><dt>代表者名</dt><dd>山田太郎</dd><dt>電話番号</dt><dd>03-1111-2222</dd></dl>';
    await store({ db, get: async () => html, sleep: async () => {} }, [raw], 'collector');
    const c = (await db.doc('companies/42').get()).data();
    expect(c?.profile).toEqual({ representative: '山田太郎', phone: '03-1111-2222' });
    expect((await db.doc('profileQueue/42').get()).exists).toBe(false);
  }, 60_000);

  it('画面からの依頼：下書き・受け渡し・音声メモを処理し、音声は消す', async () => {
    const id = '000000005.000000042';
    await db.doc(`saved/${id}`).set({
      article: { id, url: 'https://prtimes.jp/x', title: 'B社が資金調達', company: 'B社', publishedAt: '2026-11-10T10:00:00+09:00', lead: '冒頭' },
      decision: { status: 'done', at: Date.now(), how: 'manual' },
    });
    await db.doc(`notes/${id}`).set({ memo: '・電話する', stars: 2, myTags: ['提案ネタ'] });
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 };
    const client = {
      beta: {
        messages: {
          parse: async () => ({
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage,
            parsed_output: { summary: '要約', bullets: ['・事実1', '事実2'], points: [{ label: '調達額', value: '1億円' }], angles: ['切り口'], fits: [], memo: '・下書き', industry: 'SaaS' },
          }),
          create: async () => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '・整えたメモ' }] }),
        },
      },
    } as unknown as Anthropic;
    const wav = Buffer.alloc(1_000_044, 1);
    await db.doc('jobs/j1').set({ type: 'draft', id, state: 'ready', at: new Date() });
    await db.doc('jobs/j2').set({ type: 'transcribe', title: 'B社が資金調達', company: 'B社', state: 'ready', at: new Date() });
    await db.doc('jobs/j2/parts/0').set({ n: 0, data: wav.subarray(0, 800_000) });
    await db.doc('jobs/j2/parts/1').set({ n: 1, data: wav.subarray(800_000) });
    await db.doc('jobs/j3').set({ type: 'draft', id: '../x', state: 'ready', at: new Date() });
    await db.doc('jobs/old').set({ type: 'handoff', id, state: 'done', at: new Date(Date.now() - 2 * 86400e3) });
    let heard = 0;
    const r = await runJobs({ db, client: () => client, recognize: async (b) => ((heard = b.length), 'えーと電話する') });
    expect(r).toMatchObject({ draft: 1, transcribe: 1, cleaned: 1 });
    expect(heard).toBe(1_000_044);
    expect((await db.doc('jobs/j2').get()).data()).toMatchObject({ state: 'done', result: { transcript: 'えーと電話する', text: '・整えたメモ' } });
    expect((await db.collection('jobs/j2/parts').get()).size).toBe(0);
    expect((await db.doc('jobs/j3').get()).data()).toMatchObject({ state: 'failed' });
    expect((await db.doc('jobs/old').get()).exists).toBe(false);
    expect((await db.doc(`drafts/${id}`).get()).data()).toMatchObject({ state: 'done', summary: '要約', bullets: ['事実1', '事実2'], industry: 'SaaS' });
    // 読了の記事は、下書きができた時点で受け渡しに入る
    expect((await db.doc(`handoff/${id}`).get()).data()).toMatchObject({
      v: 1,
      memo: '・電話する',
      stars: 2,
      myTags: ['提案ネタ'],
      draft: { summary: '要約', memo: '・下書き' },
    });
    // 同じ記事の下書きは作り直しの依頼がない限り作らない
    await db.doc('jobs/j4').set({ type: 'draft', id, state: 'ready', at: new Date() });
    let calls = 0;
    const counting = { beta: { messages: { parse: async () => ((calls += 1), client.beta.messages.parse({} as never)) } } } as unknown as Anthropic;
    await runJobs({ db, client: () => counting, recognize: async () => '' });
    expect(calls).toBe(0);
  }, 60_000);

  it('gBizINFO：企業情報のある会社を法人番号と結びつけ、決まらない会社は印だけ付ける', async () => {
    await db.doc('companies/1').set({ name: '株式会社MUSE', profileAt: 'x', profile: { address: '東京都港区南青山2-2' } });
    await db.doc('companies/2').set({ name: '株式会社テスト', profileAt: 'x', profile: { address: '東京都港区' } });
    await db.doc('companies/3').set({ name: '株式会社まだ', profile: {} }); // 企業情報がまだ → 対象外
    await db.doc('companies/4').set({ name: '株式会社済み', profileAt: 'x', gbizAt: 'y' });
    const urls: string[] = [];
    const get = async (url: string) => {
      urls.push(url);
      if (url.includes('/hojin/1234567890123')) return { 'hojin-infos': [{ corporate_number: '1234567890123', name: '株式会社ＭＵＳＥ', representative_name: '青木 俊介', employee_number: 30 }] };
      if (url.includes('name=MUSE')) return { 'hojin-infos': [{ corporate_number: '1234567890123', name: '株式会社ＭＵＳＥ', location: '東京都港区南青山1-1' }] };
      return { 'hojin-infos': [{ corporate_number: '9', name: '株式会社テスト', location: '大阪府' }, { corporate_number: '8', name: '株式会社テスト', location: '京都府' }] };
    };
    const r = await gbizSweep({ db, get, sleep: async () => {} });
    expect(r).toMatchObject({ matched: 1, ambiguous: 1 });
    expect(urls[0]).toContain('prefecture=13');
    const c1 = (await db.doc('companies/1').get()).data()!;
    expect(c1).toMatchObject({ corporateNumber: '1234567890123', gbizMatch: 'name', gbiz: { representative: '青木 俊介', employees: 30 } });
    expect((await db.doc('companies/2').get()).data()).toMatchObject({ gbizMatch: 'ambiguous' });
    expect((await db.doc('companies/3').get()).data()!.gbizAt).toBeUndefined();
    // 利用上限などで失敗したら、その会社から次の回にやり直す
    await db.doc('companies/5').set({ name: '株式会社エラー', profileAt: 'x', profile: { address: '東京都' } });
    const r2 = await gbizSweep({ db, get: async () => { throw new Error('gBizINFO 429'); }, sleep: async () => {} });
    expect(r2).toMatchObject({ error: 'Error: gBizINFO 429' });
    expect((await db.doc('companies/5').get()).data()!.gbizAt).toBeUndefined();
    const r3 = await gbizSweep({ db, get: async () => ({ 'hojin-infos': [] }), sleep: async () => {} });
    expect(r3).toMatchObject({ none: 1 });
    // 400（受け付けられない問い合わせ）は、印を付けて次の会社へ進む（止まらない）
    await db.doc('companies/6').set({ name: '株式会社だめ', profileAt: 'x', profile: { address: '東京都' } });
    await db.doc('companies/7').set({ name: '株式会社つぎ', profileAt: 'x', profile: { address: '東京都' } });
    await db.doc('meta/gbiz').set({ cursor: '5' });
    const r4 = await gbizSweep({
      db,
      get: async (url) => {
        if (url.includes(encodeURIComponent('だめ'))) throw new GbizHttpError(400, 'search');
        return { 'hojin-infos': [] };
      },
      sleep: async () => {},
    });
    expect(r4).toMatchObject({ bad_search: 1, none: 1 });
    expect(r4).not.toHaveProperty('error');
    expect((await db.doc('companies/6').get()).data()).toMatchObject({ gbizMatch: 'error', gbizError: '400 search' });
    expect((await db.doc('companies/7').get()).data()).toMatchObject({ gbizMatch: 'none' });
  }, 60_000);

  it('cleanup は30日より前の時間バケット（続きのドキュメントも）と振り分けだけを消す', async () => {
    const now = new Date('2026-12-10T03:00:00Z'); // JST 12/10 12時 → 11/10 12時より前を消す
    for (const id of ['2026111011', '2026111011_2', '2026111012', '2026111012_2', '2026111013'])
      await db.collection('buckets').doc(id).set({ items: {} });
    for (const id of ['20261109', '20261110']) await db.collection('decisions').doc(id).set({ d: {} });
    await db.collection('saved').doc('x').set({ a: 1 });
    const r = await cleanup(db, now, 30);
    expect(r.deleted).toBe(3);
    expect((await db.collection('buckets').get()).docs.map((d) => d.id)).toEqual(['2026111012', '2026111012_2', '2026111013']);
    expect((await db.collection('decisions').get()).docs.map((d) => d.id)).toEqual(['20261110']);
    expect((await db.collection('saved').get()).size).toBe(1);
  });
});

/** 今から h 時間前の JST の YYYYMMDDHH（enrich は直近10日分だけを見るため） */
function jstHourAgo(h: number): string {
  const d = new Date(Date.now() - h * 3600e3 + 9 * 3600e3);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}`;
}
