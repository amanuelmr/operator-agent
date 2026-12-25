// The five operator-contract tools, shared by the relay and the HTTPS server.
import type { OperatorSystem } from '../system.ts';

export const TOOL_NAMES = ['describe', 'start_session', 'deliver', 'status', 'stop'] as const;

export async function callTool(sys: OperatorSystem, name: string, args: any, _dedupe: string): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  try {
    switch (name) {
      case 'describe': return { result: sys.describe(), isError: false };
      case 'status': return { result: sys.status(), isError: false };
      case 'start_session': return { result: await sys.startSessionTool(args ?? {}), isError: false };
      case 'deliver': {
        if (!args?.event_id || !args?.kind) return { result: { code: 'bad_request', error: 'event_id and kind are required' }, isError: true };
        return { result: await sys.deliver(args), isError: false };
      }
      case 'stop': {
        if (!args?.stop_id) return { result: { code: 'bad_request', error: 'stop_id is required' }, isError: true };
        return { result: sys.stop(args), isError: false };
      }
      default: return { result: { code: 'unknown_tool', error: `no tool ${name}` }, isError: true };
    }
  } catch (e) {
    sys.log('tool.failed', { tool: name, error: (e as Error).message });
    return { result: { code: 'internal_error', error: (e as Error).message.slice(0, 300) }, isError: true };
  }
}
