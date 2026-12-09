/**
 * 活动页的视觉由模型按内容写 CSS，模板只负责结构和转义。
 * 这里只做消毒：去掉能跳出 style、加载外部资源或执行脚本的写法。
 */

export const DESIGN_CSS_RULE =
  '另外给出 design_css，只写 CSS，不要写 HTML。' +
  '样式必须根据这场活动资料里的场合、季节、地点和正式程度来定，不要套用任何固定主题或通用模板。' +
  '不要渐变、玻璃拟态、大圆角、投影卡片、紫色或蓝紫科技风、emoji、装饰圆和装饰条。' +
  '颜色最多三种，背景用浅色，正文用深色，保证能读。' +
  '字体只用 Songti SC、SimSun、PingFang SC、Microsoft YaHei。' +
  '标题大小、栏宽、分隔线和图注位置按这次的内容重新决定，不要重复同一种头图配方。';

export function sanitizeDesignCss(input) {
  let css = String(input || '');
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  css = css.replace(/<\/\s*style/gi, '');
  css = css.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  css = css.replace(/@import[^;]*;?/gi, '');
  css = css.replace(/@charset[^;]*;?/gi, '');
  css = css.replace(/@font-face[\s\S]*?\}/gi, '');
  css = css.replace(/expression\s*\(/gi, '(');
  css = css.replace(/javascript\s*:/gi, '');
  css = css.replace(/url\s*\([^)]*\)/gi, 'none');
  css = css.replace(/behavior\s*:[^;}]*/gi, '');
  css = css.replace(/-moz-binding\s*:[^;}]*/gi, '');
  return css.trim().slice(0, 4000);
}
