import { handleMcpRequest } from '../../../mcp/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function handleTruthRequest(request: Request): Promise<Response> {
  return handleMcpRequest(request, { toolset: 'truth' });
}

export {
  handleTruthRequest as POST,
  handleTruthRequest as GET,
  handleTruthRequest as DELETE,
  handleTruthRequest as PUT,
  handleTruthRequest as PATCH,
};
