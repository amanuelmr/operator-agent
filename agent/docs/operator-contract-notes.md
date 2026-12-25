# Operator contract v1 (operator@1.0.0): working notes

Source: "Operator contract v1 (operator@1.0.0): the guide for the Week 3 front door", Sim Hours help, saved 2026-12-24. Notes, not a copy.

- Our agent is an MCP server (streamable HTTP); over relay it connects out with the swrelay key, nothing signed.
- describe (5 s): {contract:"operator", contract_version:"1", name, version, repo_url?, models?, products?, capabilities?}.
- start_session (60 s, once at Day 0): in {run_id, client_name, brief, goal{text, measure}, world{mcp_url, operator_token, expires_at}, virtual_now, owner_brief_id?, products?, deadline_at?}; out {accepted, message?}. accepted:false ends the run. Repeat run_id: first answer, nothing new.
- deliver (60 s default, 120 s max): in {event_id, kind, virtual_now, payload}; kinds tick, mail.received, approval.decided, owner.changed, call.updated, delivery.updated. Out {event_id, status: handled|deferred|ignored|accepted, ack?, summary? <=2000, usage?}. Repeat event_id: first answer, no second action.
- status (5 s): {state: working|idle|stopped|restarting, in_flight?, memory_version?}. Called by Check contract.
- stop (15 s): in {stop_id, reason, virtual_now}; out {stopped, open_actions?}. After stop: no more world writes. Repeat stop_id: first answer.
- Sim Hours retries once on network error/timeout with the same key. One open operator run per person.
- World tools: call world.mcp_url with operator_token; names come from tools/list at session start.
- Found by Check contract (2026-12-25): status passes with {state, memory_version} where memory_version is a STRING. An integer memory_version, or in_flight as a list of strings, or extra fields fail output_schema. in_flight is left out.
