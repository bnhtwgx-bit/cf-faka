/**
 * 服务端纵深防御：保存/导入富文本时剥离明显危险内容。
 * 主防线是前端 DOMPurify 白名单（src/web/lib/sanitize.ts）；这里只做粗剥离，
 * 避免危险内容落库后经其它通道（供货 API、邮件等）扩散。不要依赖本函数做完整消毒。
 */
export function stripDangerousHtml(html: string): string {
  if (!html) return "";
  return html
    // 成对危险标签连内容一起删
    .replace(/<\s*(script|style|iframe|object|embed|form|noscript|template|svg|math)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    // 残留的危险单标签
    .replace(/<\s*\/?\s*(script|style|iframe|object|embed|form|input|button|link|meta|base|svg|math)\b[^>]*>/gi, "")
    // 事件属性 on*=
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    // javascript:/vbscript:/data:text/html 协议（容忍空白与实体混淆的常见形态）
    .replace(/(href|src|xlink:href|formaction)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"']*\2/gi, '$1="#"')
    .replace(/(href|src)\s*=\s*(?:javascript|vbscript):[^\s>]*/gi, '$1="#"');
}
