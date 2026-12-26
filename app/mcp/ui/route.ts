import { handleMcpRequest } from '../../../mcp/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function handleUiRequest(request: Request): Promise<Response> {
  return handleMcpRequest(request, { toolset: 'ui' });
}

export {
  handleUiRequest as POST,
  handleUiRequest as GET,
  handleUiRequest as DELETE,
  handleUiRequest as PUT,
  handleUiRequest as PATCH,
};
