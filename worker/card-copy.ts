import type { Ask, Result } from "../protocol/validate.ts";

export const cardCopyGuide = [
  "- 标题写清哪个对象发生了什么，或要你决定什么。正文先说现在卡在哪里、还有什么结果没查到，再说要你做什么。",
  "- 要人操作时，写到可以照做：打开哪个应用或页面、做哪个动作、做完选什么。写清每个选项之后会发生什么，按钮用动作和结果命名。仅告知且无需操作时，写「你现在不用处理」。",
  "- 不写「请恢复已授权的浏览器连接后补核」。如果已核实具体应用、网站和登录要求，写清应用和页面，告诉本人怎样登录、登录后选哪个按钮，以及你会接着查什么。不清楚就直说，不猜。",
  "- 发出前只读一遍标题、正文和按钮，确认一个没看过这一轮的人也知道发生了什么、要不要他做事、具体怎么做。编号、内部状态和续办说明放在 about 或原始记录。会反复检查的事用稳定 key。",
];

const unclearCopy = /已授权的浏览器|恢复[^，。；\n]{0,18}浏览器连接|同版本复审|补核/;
const needsReview = ({ title, text }: Pick<Ask, "title" | "text">) => unclearCopy.test(`${title}\n${text}`);

export function hasUnclearCardCopy({ ask, notice }: Result) {
  return Boolean(ask?.some(needsReview) || notice?.some(needsReview));
}
