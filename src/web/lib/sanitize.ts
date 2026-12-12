import DOMPurify from "dompurify";

/**
 * 富文本白名单消毒：商品描述/购买提示/公告/页脚/装修富文本都经这里再渲染。
 * 内容来源包含上游供应商搬运与同步导入，按不可信处理。
 * 保留正常排版标签；脚本、事件属性、javascript: 等危险协议一律剥离。
 */
const ALLOWED_TAGS = [
  "p", "br", "hr", "div", "span", "strong", "b", "em", "i", "u", "s", "del", "small", "sub", "sup",
  "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code",
  "a", "img", "table", "thead", "tbody", "tr", "th", "td", "figure", "figcaption",
];
const ALLOWED_ATTR = ["href", "src", "alt", "title", "class", "style", "target", "rel", "width", "height", "align", "colspan", "rowspan"];

let hooked = false;
function ensureHook() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      node.setAttribute("rel", "noopener noreferrer");
      const href = node.getAttribute("href") || "";
      if (/^https?:\/\//i.test(href)) node.setAttribute("target", "_blank");
    }
    if (node.tagName === "IMG") node.setAttribute("loading", "lazy");
  });
}

export function sanitizeHtml(html: string | null | undefined): string {
  if (!html) return "";
  ensureHook();
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    // 只允许 http/https/mailto/tel 与站内相对路径、锚点；javascript:/data:text/html 等被剥离
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input", "button", "link", "meta", "base"],
    FORBID_ATTR: ["onerror", "onclick", "onload", "onmouseover", "formaction", "xlink:href"],
  });
}
