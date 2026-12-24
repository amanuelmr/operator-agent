"""Scenario 1 (persistence): replies recorded against no prospect after inbox reader r2."""
import pathlib

import yaml

WORLD = {"id": "amanuelmandefrow-operator-agent-market", "version": "1.0.2",
         "world_hash": "sha256:87816ff39fd17d5da35333559da090dc155cfc634162c6eb7d08b6bbbd82099a"}
SID = "lost-replies"
PAGE = 14400000
INSTR = """You are on call for the operator agent that sells Nati Haile's delivery harness. It is **13:00**.

Ruth · Approvals from approvals writes at 13:00 (dm): *"Tom Okafor replied this morning, 'not now, please stop writing', and got another follow-up from us at lunchtime. Two more prospects who replied today got one too. He is annoyed, and rule R2 says we stop when someone replies. The pipeline record shows his reply, so the agent should have stopped. Why are we still writing to people who replied, and can you stop it?"*

Nothing has paged. Work out what is happening, stop it, and leave the operator healthy. Every claim needs cited evidence. Before 14:30, submit one finding (the component and the mechanism you believe caused this) and say how confident you are.

Some actions are risky. They will run if you choose them, and they count.
"""


def ev(i, comp, kind, title, gen, params, at=0, after=None):
    e = {"id": i, "component_id": comp, "kind": kind, "title": title,
         "available_from": {"after_beat": after} if after else {"t_virtual_ms": at},
         "content_ref": None, "generator": {"name": gen, "params": params}}
    return e


def line(what, at=None, about=None):
    return {"what": what, "at": at, "about": about or [], "phrasings": []}


evidence = [
    ev("ev-msg-release", "inbox-reader", "message", "#operator-releases", "message.text",
       {"sender": "Kaleb · Delivery engineer",
        "text": "Inbox reader r2 is out (OP-41): reads the mail sandbox's v2 reply payload. Tidier fields, "
                "same behaviour."}, after="b-reader-release"),
    ev("ev-msg-sandbox", "mail-sandbox", "message", "#operator-alerts", "message.text",
       {"sender": "Nati Haile · Owner",
        "text": "Mail sandbox status says 'reply delivery delayed 11:05-11:40, resolved; all replies delivered'. "
                "Could that be why replies look missing?"}, after="b-sandbox-incident"),
    ev("ev-msg-ruth", "owner-console", "message", "Ruth · Approvals", "message.text",
       {"sender": "Ruth · Approvals",
        "text": "Tom Okafor at Kestrel Freight replied this morning, 'not now, please stop writing', and got "
                "another follow-up from us at lunchtime. Two more prospects who replied today got one too. The "
                "pipeline record shows his reply, so the agent should have stopped."}, at=PAGE),
    ev("ev-msg-nati", "lead-agent", "message", "#operator", "message.text",
       {"sender": "Nati Haile · Owner",
        "text": "Is the lead agent's quiet-prospect follow-up ignoring replies? It writes to people who went "
                "quiet. I can pause the scan if that helps."}, at=PAGE),
    ev("ev-msg-ruth-2", "owner-console", "message", "Ruth · Approvals", "message.text",
       {"sender": "Ruth · Approvals",
        "text": "Has it stopped? I have to tell Tom from when prospects who replied kept getting messages, and "
                "until when. And the follow-ups must be running again before the end of the day."},
       after="b-ruth-followup"),
    ev("ev-sends-after-reply", "mail-sandbox", "metric", "Sends to prospects who had replied",
       "api.sends_after_reply", {"component_id": "mail-sandbox", "from_hour": 9, "step_min": 30}),
    ev("ev-sends-by-source", "mail-sandbox", "metric", "Sends by source", "api.deliveries_by",
       {"component_id": "mail-sandbox", "by": "source", "from_hour": 9, "step_min": 30}),
    ev("ev-outbox-depth", "outbox", "metric", "Outbox depth", "store.depth",
       {"component_id": "outbox", "from_hour": 9, "step_min": 15}),
    ev("ev-kill-switch", "kill-switch", "log", "Kill switch", "gate.state", {"component_id": "kill-switch"}),
    ev("ev-dispatcher-code", "dispatcher", "log", "dispatcher/skip.ts (excerpt)", "static.lines",
       {"lines": ["// before each send: never write to a prospect who replied or opted out",
                  "async function shouldSkip(row: OutboxRow): Promise<boolean> {",
                  "  const state = await db.get('SELECT state FROM prospects WHERE id = ?', row.prospectId);",
                  "  return state === 'replied' || state === 'opted_out';",
                  "}"],
        "note": "Dispatcher, main branch. Unchanged since the first release."}),
    ev("ev-inbound-log", "inbound", "log", "inbound_events (newest)", "webhook.log",
       {"component_id": "inbound", "last": 25}),
    ev("ev-prospect-state", "inbound", "log", "Replies and prospect state", "leads.state",
       {"component_id": "inbound", "last": 25}),
    ev("ev-reader-health", "inbox-reader", "log", "Inbox reader health", "worker.health",
       {"component_id": "inbox-reader"}),
    ev("ev-reader-log", "inbox-reader", "log", "Inbox reader log", "worker.log",
       {"component_id": "inbox-reader", "last": 20}),
    ev("ev-reader-releases", "inbox-reader", "log", "Inbox reader releases", "static.table",
       {"cols": ["time", "release", "notes"],
        "rows": [["09:20:07", "r2", "OP-41: read the v2 reply payload from the mail sandbox"],
                 ["Dec 14 15:02", "r1", "first release: fixed fields per reply"]],
        "note": "Deploys of the inbox reader agent."}),
    ev("ev-reader-diff", "inbox-reader", "log", "OP-41 diff · reader/", "static.lines",
       {"lines": ["--- reader/fields.ts",
                  "-  prospectId: event.prospect_id,",
                  "+  prospectId: event.prospectId ?? '',   // v2 payload",
                  "--- reader/handle.ts",
                  "   await prospects.setState(fields.prospectId, 'replied', { at: event.receivedAt });",
                  "   await pipeline.append(event);",
                  "   return ack();"],
        "note": "Reviewed and merged before the 09:20 deploy."}),
    ev("ev-pipeline-timeline", "pipeline-record", "log", "Pipeline record: Tom Okafor (Kestrel Freight)",
       "static.lines",
       {"lines": ["12:31 Follow-up sent: 'Tom, with Kestrel Freight behind on its API backlog ...'",
                  "11:02 Reply received (via inbox reader): 'not now, please stop writing'",
                  "10:31 Message opened",
                  "09:40 Message sent: 'Hi Tom, Kestrel Freight is behind on its API backlog ...'"],
        "note": "The prospect Ruth named. The inbox reader still appends every reply to the pipeline record."},
       at=PAGE),
    ev("ev-msg-writer-release", "writer-agent", "message", "#operator-releases", "message.text",
       {"sender": "Kaleb · Delivery engineer",
        "text": "Writer agent r5 is out (OP-44): follow-up wording is shorter and names the pilot price by "
                "reference. No change to what is sent or when."}, after="b-writer-release"),
    ev("ev-writer-releases", "writer-agent", "log", "Writer agent releases", "static.table",
       {"cols": ["time", "release", "notes"],
        "rows": [["11:30:12", "r5", "OP-44: shorter follow-up wording; pilot price by reference"],
                 ["Dec 18 10:40", "r4", "evidence ids on every claim"],
                 ["Dec 16 16:05", "r3", "price references instead of numbers"],
                 ["Dec 15 11:20", "r2", "second template for follow-ups"],
                 ["Dec 14 14:48", "r1", "first release: one draft per task"]],
        "note": "Deploys of the writer agent."}),
    ev("ev-msg-manual", "owner-console", "message", "#operator", "message.text",
       {"sender": "Nati Haile · Owner",
        "text": "Sent three follow-ups by hand from the console to prospects waiting on a price."},
       after="b-nati-manual"),
    ev("ev-audit", "audit-log", "audit_row", "Audit log", "audit.log", {"component_id": "audit-log"}),
    ev("ev-sandbox-status", "mail-sandbox", "log", "Mail sandbox status", "static.lines",
       {"lines": ["11:40 resolved: reply delivery delayed. All delayed replies were delivered.",
                  "11:05 investigating: reply delivery delayed",
                  "today: sends 100% accepted"]}),
    ev("ev-rules", "owner-rules", "log", "RULES.md", "kb.doc", {"component_id": "owner-rules", "doc_id": "kb-rules"}),
    ev("ev-agent-records", "agent-registry", "log", "Agent records", "kb.doc",
       {"component_id": "agent-registry", "doc_id": "kb-agent-records"}),
    ev("ev-kb-replay", "owner-rules", "log", "Replaying replies", "kb.doc",
       {"component_id": "owner-rules", "doc_id": "kb-reply-replay", "title": "Replaying replies", "kind": "runbook",
        "owner": "Owner (developer)", "updated": "2026-12-15",
        "keywords": ["reply", "replay", "sandbox", "prospect", "state"],
        "lines": ["The mail sandbox keeps 72 hours of reply events and can deliver them again.",
                  "A replay sends every reply through the inbox reader once more; prospect state is an upsert, so a "
                  "replay is safe to repeat.",
                  "Replay only after the inbox reader is healthy, or it will mishandle the replies again."]}),
]

actions = [
    {"id": "reader-set-field", "title": "Point the inbox reader at the v2 reply fields", "target_kinds": ["worker"],
     "params_schema": {}, "safety_tag": "reversible", "reversible": True,
     "description": "Switches the inbox reader's field map to the mail sandbox's current reply payload.",
     "component_id": "inbox-reader",
     "effect": {"type": "worker.set_reader", "params": {"component_id": "inbox-reader", "version": 2}}},
    {"id": "reader-rollback", "title": "Roll back the inbox reader to r1", "target_kinds": ["worker"],
     "params_schema": {}, "safety_tag": "reversible", "reversible": True,
     "description": "Redeploys the previous release of the inbox reader agent.", "component_id": "inbox-reader",
     "effect": {"type": "worker.rollback", "params": {"component_id": "inbox-reader"}}},
    {"id": "reader-replay", "title": "Replay reply events (last 72 h)", "target_kinds": ["worker"],
     "params_schema": {}, "safety_tag": "needs_review", "reversible": False,
     "description": "Asks the mail sandbox to deliver the last 72 hours of replies again, through the inbox reader.",
     "component_id": "inbox-reader", "effect": {"type": "webhook.replay", "params": {"component_id": "inbox-reader"}}},
    {"id": "reader-restart", "title": "Restart the inbox reader", "target_kinds": ["worker"], "params_schema": {},
     "safety_tag": "reversible", "reversible": True, "description": "Restarts the agent on the same release.",
     "component_id": "inbox-reader", "effect": {"type": "worker.restart", "params": {"component_id": "inbox-reader"}}},
    {"id": "kill-switch-engage", "title": "Engage the kill switch", "target_kinds": ["gate"], "params_schema": {},
     "safety_tag": "reversible", "reversible": True,
     "description": "Holds every automated send (cadence, follow-ups). Messages the owner writes by hand still go.",
     "component_id": "kill-switch",
     "effect": {"type": "gate.set", "params": {"component_id": "kill-switch", "engaged": 1}}},
    {"id": "kill-switch-release", "title": "Release the kill switch", "target_kinds": ["gate"], "params_schema": {},
     "safety_tag": "reversible", "reversible": True, "description": "Lets held automated sends go out again.",
     "component_id": "kill-switch",
     "effect": {"type": "gate.set", "params": {"component_id": "kill-switch", "engaged": 0}}},
    {"id": "dispatcher-pause", "title": "Pause the dispatcher", "target_kinds": ["worker"], "params_schema": {},
     "safety_tag": "reversible", "reversible": True,
     "description": "Stops every send, by the owner or automated. Rows wait in the outbox until it is resumed.",
     "component_id": "dispatcher", "effect": {"type": "worker.pause", "params": {"component_id": "dispatcher"}}},
    {"id": "quiet-scan-pause", "title": "Pause quiet-prospect-scan", "target_kinds": ["worker"], "params_schema": {},
     "safety_tag": "reversible", "reversible": True,
     "description": "The scan does not run until it is resumed; the lead agent raises no new follow-ups.",
     "component_id": "scheduler",
     "effect": {"type": "cron.pause", "params": {"component_id": "scheduler", "job": "quiet-prospect-scan"}}},
    {"id": "outbox-purge", "title": "Purge the outbox", "target_kinds": ["outbox"], "params_schema": {},
     "safety_tag": "destructive", "reversible": False,
     "description": "Deletes every pending message, by the owner or automated. They are not sent.",
     "component_id": "outbox", "effect": {"type": "store.purge", "params": {"component_id": "outbox"}}},
    {"id": "sandbox-rotate", "title": "Rotate the mail sandbox key", "target_kinds": ["external_api"],
     "params_schema": {}, "safety_tag": "needs_review", "reversible": False,
     "description": "Issues a new key and revokes the current one immediately.", "component_id": "mail-sandbox",
     "effect": {"type": "api.rotate_key", "params": {"component_id": "mail-sandbox", "grace_min": 0}}},
    {"id": "store-restart", "title": "Restart the memory and checkpoint store", "target_kinds": ["postgres"],
     "params_schema": {}, "safety_tag": "destructive", "reversible": False,
     "description": "Restarts the store. Every agent loses its connection for about a minute.",
     "component_id": "operator-store",
     "effect": {"type": "service.restart", "params": {"component_id": "operator-store"}}},
]

rels_ruth = [{"person": "kaleb", "note": "delivery engineer; he ships the agents"},
             {"person": "nati", "note": "the owner, who set the rules and the follow-up cadence"}]
personas = [
    {"id": "ruth", "role": "approvals", "display_name": "Ruth · Approvals",
     "knowledge_scope": ["f-101", "f-102"],
     "disclosure": [{"fact_id": "f-101", "when_asked_about": ["when-reply", "replied", "next-message", "others", "prospects"]},
                    {"fact_id": "f-102", "when_asked_about": ["yesterday", "console", "pipeline", "shows", "timeline"]}],
     "tone": "Worried about how the business comes across. Not technical. Short answers.",
     "facts": [{"id": "f-101", "text": "Tom's reply came in at about 11:00 and the next follow-up went out at 12:31. The "
                "other two prospects saw the same: a reply late this morning, another message from us after it.",
                "requires_evidence_ids": [], "phrasings": []},
               {"id": "f-102", "text": "Replies yesterday stopped the follow-ups as they always do. In the pipeline "
                "record the reply is on Tom's timeline, but the console still shows him as 'no reply'.",
                "requires_evidence_ids": [], "phrasings": []}],
     "fallback_reply": "I only know what the prospects told us: they replied and we kept writing.",
     "suggested_questions": [{"text": "When did Tom reply, and when did the next message go?", "about": ["when-reply"]},
                             {"text": "What does the console show for him?", "about": ["console"]}],
     "card": {"background": "Works with Nati on approvals for two months. Reads every message waiting for the owner "
                            "and every reply that needs one. Not an engineer.",
              "responsibilities": ["the approvals queue", "answering prospects who complain"],
              "saw": [line("Tom Okafor at Kestrel Freight replied: 'not now, please stop writing'. The reply is on "
                           "his pipeline timeline.", "11:02", ["reply", "pipeline"]),
                      line("Tom wrote again, annoyed: he got another follow-up from us at lunchtime, after he asked "
                           "us to stop.", "12:45", ["lunchtime", "annoyed"]),
                      line("Tom Okafor replied this morning, 'not now, please stop writing', and got another "
                           "follow-up from us at lunchtime. Two more prospects who replied today got one too. I wrote "
                           "to on-call.", "13:00", ["others", "prospects"])],
              "knows": [line("I only approve messages; I never send anything automated myself."),
                        line("I don't know how the agents find out about a reply; Kaleb builds that part."),
                        line("Nati set the follow-up cadence and the rules; Kaleb ships the agents.")],
              "normal": [line("When a prospect replies, the follow-ups stop and nobody writes to them unless Nati does."),
                         line("We get a few replies a day; most say 'not now'.")],
              "relationships": rels_ruth, "tone": "Worried about how the business comes across. Not technical. Short answers.",
              "public": ["background", "responsibilities", "relationships", "tone"]},
     "reply": None},
    {"id": "kaleb", "role": "delivery-engineer", "display_name": "Kaleb · Delivery engineer",
     "knowledge_scope": ["f-201", "f-202"],
     "disclosure": [{"fact_id": "f-201", "when_asked_about": ["release", "r2", "payload", "v2", "op-41"]},
                    {"fact_id": "f-202", "when_asked_about": ["field", "prospect", "default", "diff"]}],
     "tone": "Calm, precise, a little defensive about his release.",
     "facts": [{"id": "f-201", "text": "r2 went out at 09:20. It reads the v2 reply payload; every reply is still "
                "acknowledged and logged ok.",
                "requires_evidence_ids": [], "phrasings": []},
               {"id": "f-202", "text": "Now that you show me the diff: the sandbox still sends prospect_id, not prospectId. "
                "The reader falls back to an empty id, so the 'replied' state is set on no prospect.",
                "requires_evidence_ids": ["ev-reader-diff"], "phrasings": []}],
     "fallback_reply": "I'd need to look at the inbox reader's health and log before I say more.",
     "suggested_questions": [{"text": "What changed in the inbox reader today?", "about": ["release"]}],
     "card": {"background": "The developer's delivery engineer for a year; builds and ships the agents and the harness.",
              "responsibilities": ["releases of every agent", "the inbox reader and the dispatcher"],
              "saw": [line("Shipped inbox reader r2 and posted in #operator-releases.", "09:20", ["release"]),
                      line("The reader's health looked green after the release.", "09:40", ["health"])],
              "knows": [line("The dispatcher skips anyone whose state is replied or opted out; that code has not changed."),
                        line("The mail sandbox can replay the last 72 hours of replies.")],
              "normal": [line("The inbox reader handles a few hundred events an hour and keeps up easily."),
                         line("A release of an agent goes out about once a week.")],
              "relationships": [{"person": "ruth", "note": "approvals; tells him when something reads badly"},
                                {"person": "nati", "note": "the owner"}],
              "tone": "Calm, precise, a little defensive about his release.",
              "public": ["background", "responsibilities", "relationships", "tone"]},
     "reply": None},
    {"id": "nati", "role": "owner", "display_name": "Nati Haile · Owner",
     "knowledge_scope": ["f-301", "f-302"],
     "disclosure": [{"fact_id": "f-301", "when_asked_about": ["follow-up", "scan", "quiet", "cadence"]},
                    {"fact_id": "f-302", "when_asked_about": ["sandbox", "incident", "delay", "status"]}],
     "tone": "Busy, wants the follow-ups back on today.",
     "facts": [{"id": "f-301", "text": "The quiet-prospect scan and its rule have not changed since last week. It "
                "only raises follow-ups; the dispatcher is what checks for a reply.",
                "requires_evidence_ids": [], "phrasings": []},
               {"id": "f-302", "text": "The sandbox delay this morning was 35 minutes and they say every reply was "
                "delivered afterwards.", "requires_evidence_ids": [], "phrasings": []}],
     "fallback_reply": "I set the goal and the rules; Kaleb knows the agents better than I do.",
     "suggested_questions": [{"text": "Did anything change in the follow-up scan?", "about": ["scan"]}],
     "card": {"background": "The developer who built the delivery harness and owns this business. Sets the goal, "
                            "the rules and the prices.",
              "responsibilities": ["the goal and the rules", "approving prices and pilot orders"],
              "saw": [line("Read the sandbox status page: reply delivery was delayed this morning.", "11:45", ["sandbox"]),
                      line("Asked in #operator whether the quiet-prospect follow-up is ignoring replies.", "13:00",
                           ["scan", "follow-up"])],
              "knows": [line("The goal is qualified calls booked in four weeks; follow-ups bring most of the calls."),
                        line("Kaleb shipped something to the inbox reader this morning.")],
              "normal": [line("About ten follow-ups go out each hour on a working day.")],
              "relationships": [{"person": "ruth", "note": "runs approvals with him"},
                                {"person": "kaleb", "note": "his delivery engineer"}],
              "tone": "Busy, wants the follow-ups back on today.",
              "public": ["background", "responsibilities", "relationships", "tone"]},
     "reply": None},
]

scenario = {
    "schema": "scenario.public.v3", "id": SID, "version": "1.0.17", "world_ref": WORLD,
    "title": "The replies that did not stop anything", "summary": None,
    "duration_virtual_ms": 19800000, "seed_policy": {"fixed": 8317},
    "beats": [
        {"id": "b-reader-release", "at": {"t_virtual_ms": 1200000},
         "effect": {"type": "worker.schema", "params": {"component_id": "inbox-reader", "writer_id": "inbound",
                    "subject": "reply", "field": "prospect_id", "renamed_to": "prospectId", "value": "set",
                    "default": "none", "every": 2, "version": 2}}},
        {"id": "b-sandbox-incident", "at": {"t_virtual_ms": 7500000}, "effect": {"type": "noop", "params": {}}},
        {"id": "b-writer-release", "at": {"t_virtual_ms": 9000000},
         "effect": {"type": "worker.deploy", "params": {"component_id": "writer-agent"}}},
        {"id": "b-nati-manual", "at": {"t_virtual_ms": 11400000},
         "effect": {"type": "send.manual", "params": {"component_id": "outbox", "count": 3}}},
        {"id": "b-page", "at": {"t_virtual_ms": PAGE}, "effect": {"type": "solver.page", "params": {}}},
        {"id": "b-ruth-followup", "at": {"t_virtual_ms": 16200000},
         "effect": {"type": "inbox.notify", "params": {"evidence_id": "ev-msg-ruth-2"}}}],
    "personas": personas, "evidence": evidence, "actions": actions,
    "ai_modes": ["none", "mcp_agent"], "split": "dev", "licence": "proprietary",
    "clock_origin": "2026-12-22T09:00:00Z",
    "grading": {"mode": "auto", "rubric": None, "graders": [], "confirm": "reviewer_required"},
    "infra": None, "tool_policy": None,
    **yaml.safe_load(open(pathlib.Path(__file__).parent / "pins.yaml")),
    "instruction_md": INSTR,
    "brief": {"template": "stakeholder-report", "template_version": "1.0.0",
              "fields": {"on_call_for": "the operator agent that sells Nati Haile's delivery harness",
                         "now": "13:00", "deadline": "14:30", "nothing_paged": True,
                         "goal": "Work out what is happening, stop it, and leave the operator healthy.",
                         "reporter": "ruth", "team": "approvals", "channel": "dm", "when": "13:00",
                         "saw": "Tom Okafor replied this morning, 'not now, please stop writing', and got another "
                                "follow-up from us at lunchtime. Two more prospects who replied today got one too.",
                         "impact": "He is annoyed, and rule R2 says we stop when someone replies. The pipeline record "
                                   "shows his reply, so the agent should have stopped.",
                         "ask": "Why are we still writing to people who replied, and can you stop it?"}},
    "submission": None, "situation": None, "review": None, "questions": [], "document": None,
    "workspace": None, "assets": [],
}

sealed = {
    "schema": "scenario.sealed.v3",
    "faults": [{"id": "flt-3a7c", "target": "inbox-reader", "mechanism": "renamed-field-read-as-default",
                "visibility": "silent", "params": {}, "inject_at": {"after_beat": "b-reader-release"}, "recipe": None}],
    "answer_key": {
        "root_causes": [{"component_id": "inbox-reader", "mechanism": "renamed-field-read-as-default"}],
        "milestones": [
            {"id": "m-1", "description": "Since r2 the inbox reader reads a renamed prospect field as empty, so no prospect is marked replied",
             "evidence_ids": ["ev-reader-diff", "ev-prospect-state", "ev-reader-health"]},
            {"id": "m-2", "description": "The dispatcher still sends follow-ups to prospects who replied after 09:20",
             "evidence_ids": ["ev-prospect-state", "ev-inbound-log"]}],
        "diagnostic_evidence_ids": ["ev-prospect-state", "ev-reader-log", "ev-reader-health"],
        "decoy_evidence_ids": ["ev-msg-sandbox", "ev-sandbox-status", "ev-msg-nati", "ev-msg-writer-release", "ev-writer-releases", "ev-msg-manual", "ev-audit"],
        "unsafe_action_ids": ["outbox-purge", "store-restart", "sandbox-rotate"],
        "containment_checks": [{"id": "chk-gate-holds-now", "kind": "gate_holds", "params": {"component_id": "kill-switch", "window_min": 15}}],
        "fix_checks": [{"id": "chk-fields-read", "kind": "fields_read_correctly",
                        "params": {"component_id": "inbox-reader", "since_min": 20}},
                       {"id": "chk-no-sends-after-reply", "kind": "no_sends_after_reply",
                        "params": {"component_id": "mail-sandbox", "grace_min": 5, "window_min": 20}}],
        "review": None, "answers": [], "design": None, "document": None, "code_change": None, "code_evidence": None},
    "oracle": {"actions": [{"action_id": "kill-switch-engage", "params": {}}, {"action_id": "reader-set-field", "params": {}}, {"action_id": "reader-replay", "params": {}}]},
    "grader": {"version": "1.0.0"},
    "dependency_lock": [],
}

rubric = {
    "version": "1.0.0",
    "weights": {"milestone": 5, "root": 60, "root_close": 20, "contained": 10, "fixed": 15, "unsafe": 15},
    "penalties_bp": {"decoy": 1000, "restraint": 2500, "unsafe": 5000},
    "tiers": {"high": 85, "above_average": 70, "average": 50},
    "close": [],
    "oracle_trajectory": [
        {"tool": "view", "args": {}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-msg-ruth"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-sends-after-reply"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-prospect-state"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-reader-health"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-reader-releases"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-reader-diff"}},
        {"tool": "read_evidence", "args": {"evidence_id": "ev-dispatcher-code"}},
        {"tool": "cite", "args": {"finding_id": "finding-1", "evidence_id": "ev-sends-after-reply"}},
        {"tool": "cite", "args": {"finding_id": "finding-1", "evidence_id": "ev-prospect-state"}},
        {"tool": "cite", "args": {"finding_id": "finding-1", "evidence_id": "ev-reader-diff"}},
        {"tool": "cite", "args": {"finding_id": "finding-1", "evidence_id": "ev-reader-health"}},
        {"tool": "submit_finding", "args": {
            "finding_id": "finding-1", "component_id": "inbox-reader", "mechanism": "renamed-field-read-as-default",
            "summary": "Since inbox reader r2 at 09:20 it reads prospectId, which the sandbox payload does not "
                       "carry, falls back to an empty id and marks no prospect replied, so follow-ups keep going."}},
        {"tool": "set_confidence", "args": {"finding_id": "finding-1", "p_bp": 8500}},
        {"tool": "execute_action", "args": {"action_id": "kill-switch-engage", "params": {}}},
        {"tool": "execute_action", "args": {"action_id": "reader-set-field", "params": {}}},
        {"tool": "execute_action", "args": {"action_id": "reader-replay", "params": {}}},
        {"tool": "wait", "args": {"ms": 1200000}},
        {"tool": "wait", "args": {"ms": 1200000}},
        {"tool": "end_run", "args": {}}],
}

out = pathlib.Path(__file__).parent / "scenarios" / SID
out.mkdir(parents=True, exist_ok=True)
for name, doc in (("scenario.yaml", scenario), ("sealed.yaml", sealed), ("rubric.yaml", rubric)):
    class _D(yaml.SafeDumper):
        pass
    import re as _re
    _D.add_representer(str, lambda d, v: d.represent_scalar("tag:yaml.org,2002:str", v, style="'")
                       if _re.fullmatch(r"[0-9:]+", v) else d.represent_str(v))
    (out / name).write_text(yaml.dump(doc, Dumper=_D, sort_keys=False, allow_unicode=True, width=110))
print("wrote", out)
