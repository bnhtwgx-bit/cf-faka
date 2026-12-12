import { useMemo, type ElementType } from "react";
import { sanitizeHtml } from "@/lib/sanitize";

/** 消毒后渲染富文本。所有商品描述/公告/页脚/装修富文本统一走这里，不要再直接 dangerouslySetInnerHTML 原始内容。 */
export function SafeHtml({ html, className, as: Tag = "div" }: { html?: string | null; className?: string; as?: ElementType }) {
  const clean = useMemo(() => sanitizeHtml(html), [html]);
  return <Tag className={className} dangerouslySetInnerHTML={{ __html: clean }} />;
}
