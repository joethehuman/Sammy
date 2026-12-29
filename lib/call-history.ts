import { fromMarkdown } from "mdast-util-from-markdown";
import { chatLink, suppliedChatLinks } from "./chat-link";
import { hiddenMemberMessage, transcriptDisplays, type DisplayField } from "./family-transcript-display";
import { recordedForecast } from "./weather-source";

export type Call = {
  ended: string | null;
  reason: string | null;
  title?: string | null;
  notice?: "late" | "unspoken" | "result" | "update" | null;
  messages: {
    id: string;
    role: "user" | "assistant";
    body: string;
    state: "streaming" | "complete" | "interrupted" | "withdrawn";
    delivery?: "request" | "late" | "unspoken" | "result" | "update" | "legacy";
    reviewId?: string;
    links?: { url: string; label: string }[];
  }[];
};

export type SpeechLine = Call["messages"][number] & {
  field: DisplayField | null;
  requests:
    | {
        id: string;
        question: string;
        display: string | null;
        answer: string | null;
        sources: { title: string; url: string }[];
      }[]
    | null;
};

// Use the very same event order and review projection while a call is open
// and for a page fetched later. A cursor belongs to this exact call, and can
// point at a result as well as a speech line. Only hydrate the selected page.
export function callLines(paged: boolean) {
  const pending = paged ? "$5" : "$6";
  const page = paged
    ? `WHERE $4::uuid IS NULL OR (created_at,position,id) >
    (SELECT created_at,position,id FROM events WHERE id=$4)`
    : "";
  return `(
    WITH requests AS MATERIALIZED (
      SELECT r.*,t.created_at,t.answered_at,t.question,t.family_display_question,t.answer,t.family_display_answer,
        t.reply_withdrawn_at,t.private_google,t.status,t.tool_sources
      FROM sammy_call_requests r JOIN turns t ON t.id=r.turn_id
      WHERE r.call_id=p.id AND r.profile_id=p.profile_id AND r.conversation_id=p.conversation_id
    ), events AS MATERIALIZED (
      SELECT m.created_at,0 AS position,m.id,'speech' AS kind FROM device_call_messages m WHERE m.call_id=p.id
      UNION ALL
      SELECT min(created_at),0,request_message,'request' FROM requests WHERE message_id IS NULL GROUP BY request_message
      UNION ALL
      SELECT greatest(r.answered_at,r.created_at,m.created_at),1,r.turn_id,r.delivery
      FROM requests r LEFT JOIN device_call_messages m ON m.id=r.message_id WHERE r.delivery IS NOT NULL
    ), page AS (
      SELECT * FROM events ${page} ORDER BY created_at,position,id ${paged ? "LIMIT $6" : ""}
    )
    SELECT ${paged ? "CASE WHEN $4::uuid IS NOT NULL AND NOT EXISTS (SELECT FROM events WHERE id=$4) THEN NULL ELSE" : ""}
      coalesce(jsonb_agg(jsonb_build_object(
        'id',e.id,'role',coalesce(m.role,CASE WHEN e.kind='request' THEN 'user' ELSE 'assistant' END),
        'body',CASE WHEN state.value='withdrawn' THEN 'Response removed.'
          WHEN m.role='user' THEN coalesce(m.member_display,CASE WHEN ${pending} THEN m.body ELSE 'Checking message…' END)
          ELSE coalesce(m.body,'') END,
        'state',state.value,
        'delivery',CASE WHEN e.kind NOT IN ('speech','removed') THEN e.kind END,
        'reviewId',CASE WHEN state.value='withdrawn' OR
            (state.value='complete' AND r.turn_id IS NOT NULL AND e.kind<>'request') THEN (SELECT id FROM reply_reviews
          WHERE profile_id=p.profile_id AND id IN (e.id,r.turn_id) ORDER BY id=e.id DESC LIMIT 1) END,
        'field',CASE WHEN state.value='withdrawn' THEN NULL
          WHEN m.role='user' AND m.member_display IS NULL AND m.state IN ('complete','interrupted') THEN
            jsonb_build_object('id',e.id,'kind','callQuestion','value',m.body,'display',NULL,'memberInput','spoken')
          WHEN e.kind='request' THEN
            jsonb_build_object('id',r.turn_id,'kind','question','value',r.question,'display',r.family_display_question,'memberInput','spoken')
          WHEN e.kind<>'speech' THEN
            jsonb_build_object('id',r.turn_id,'kind','answer','value',r.answer,'display',r.family_display_answer) END,
        'requests',CASE WHEN m.role='user' THEN (
          SELECT jsonb_agg(jsonb_build_object('id',q.turn_id,'question',q.question,'display',q.family_display_question,
            'answer',CASE WHEN q.status='complete' AND q.reply_withdrawn_at IS NULL AND NOT q.private_google
              AND q.family_display_answer=q.answer AND NOT EXISTS (SELECT FROM device_call_messages denied
                WHERE denied.call_id=p.id AND denied.reply_request_id=q.client_turn_id AND denied.state='withdrawn')
              THEN q.family_display_answer END,
            'sources',(SELECT coalesce(jsonb_agg(jsonb_build_object('url',s.url,'title',s.title)),'[]')
              FROM jsonb_to_recordset(q.tool_sources) s(url text,title text))))
          FROM requests q WHERE q.message_id=e.id
        ) END
      ) ORDER BY e.created_at,e.position,e.id),'[]'::jsonb) ${paged ? "END" : ""}
    FROM page e
    LEFT JOIN device_call_messages m ON e.kind='speech' AND m.id=e.id AND m.call_id=p.id
    LEFT JOIN LATERAL (
      SELECT * FROM requests q WHERE CASE e.kind
        WHEN 'speech' THEN q.client_turn_id=m.reply_request_id
        WHEN 'request' THEN q.request_message=e.id
        ELSE q.turn_id=e.id END ORDER BY q.created_at DESC,q.turn_id DESC LIMIT 1
    ) r ON true
    CROSS JOIN LATERAL (SELECT CASE
      WHEN m.state='withdrawn' OR (e.kind<>'request' AND r.reply_withdrawn_at IS NOT NULL) THEN 'withdrawn'
      WHEN (p.expired OR p.ended_at IS NOT NULL) AND m.state='streaming'
        THEN CASE WHEN m.role='assistant' THEN 'withdrawn' ELSE 'interrupted' END
      ELSE coalesce(m.state,'complete') END AS value) state
  )`;
}

export function speechReview(line: SpeechLine): DisplayField[] {
  const fields: DisplayField[] = line.field ? [line.field] : [];
  for (const request of line.requests ?? [])
    fields.push({
      id: request.id,
      kind: "question",
      value: request.question,
      display: request.display,
      memberInput: "spoken",
    });
  return fields;
}

function addCitations(links: Map<string, string>, answer: string) {
  if (!/https?:\/\//i.test(answer)) return;
  const document = fromMarkdown(answer);
  const definitions = new Map<string, string>();
  for (const node of document.children)
    if (node.type === "definition") definitions.set(node.identifier, node.url);
  function add(href: string, label?: string) {
    const url = chatLink(href);
    if (url && (label || !links.has(url.href))) links.set(url.href, label || url.href);
  }
  function visit(node: (typeof document.children)[number]) {
    if (node.type === "link" || node.type === "linkReference") {
      const href = node.type === "link" ? node.url : definitions.get(node.identifier);
      const [label] = node.children;
      if (href) add(href, node.children.length === 1 && label.type === "text" ? label.value : undefined);
    } else if (node.type === "text") {
      for (const href of suppliedChatLinks(node.value)) add(href);
    } else if ("children" in node) node.children.forEach(visit);
  }
  document.children.forEach(visit);
}

export function reviewedLine(
  { field, requests, reviewId, delivery, ...line }: SpeechLine,
  displays: Awaited<ReturnType<typeof transcriptDisplays>>,
) {
  const body = field ? displays.get(field.kind, field.id) || line.body || "Checking message…" : line.body;
  const links = new Map<string, string>();
  // Search hits, raw titles and excerpts aren't publications. Only carry links
  // in the reviewed reply and the existing location-free forecast attribution.
  if (
    line.state === "complete" &&
    body !== hiddenMemberMessage &&
    !displays.isPending("callQuestion", line.id)
  ) {
    for (const request of requests ?? []) {
      if (
        !request.answer ||
        displays.isPending("question", request.id) ||
        displays.get("question", request.id) !== request.question
      )
        continue;
      addCitations(links, request.answer);
      const forecast = recordedForecast(request.sources);
      if (forecast) links.set(forecast.url, forecast.provider + " · Forecast");
    }
  }
  return {
    ...line,
    body,
    ...(delivery && { delivery }),
    ...(reviewId && { reviewId }),
    ...(links.size && { links: Array.from(links, ([url, label]) => ({ url, label })) }),
  };
}
