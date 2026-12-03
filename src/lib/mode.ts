import type { AiJudgement, Article, Item } from '../types';
import { mockJudge } from './mockJudge';
import { isGtnRelated } from './gtn';
import { matchRules } from './exclusion';

export { AI_SCORING } from './flags';
export { isGame } from './exclusion';

/** GTN関連のタグは保存せず、画面で読み込むときにタイトル・会社名から付ける（条件を変えると過去の記事にもすぐ反映される） */
const withGtn = (j: AiJudgement, a: Article): AiJudgement =>
  !j.tags.includes('gtn') && isGtnRelated(a.title, a.company) ? { ...j, tags: [...j.tags, 'gtn'] } : j;

export const toItem = (a: Article): Item => ({
  ...a,
  ts: new Date(a.publishedAt).getTime(),
  judge: withGtn(a.ai ?? mockJudge(a), a),
  rules: matchRules(a),
});
