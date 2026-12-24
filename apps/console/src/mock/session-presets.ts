import {
  MAX_SESSION_PRESETS_PER_KIND,
  SaveEnvironmentSchema,
  PresetIdSchema,
  SaveRepositorySchema,
  type Environment,
  type RegisteredRepository,
} from '@cloud-opencode/contracts/public-api';

export function presetMock(
  path: 'environments' | 'repositories',
  rows: (Environment | RegisteredRepository)[],
  method: string,
  id: string | undefined,
  body: unknown,
  save: () => void,
) {
  if (method === 'GET' && !id) {
    return Response.json({
      items: [...rows].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    });
  }
  const notFound = () => Response.json({ code: 'CONSOLE_ROUTE_NOT_FOUND' }, { status: 404 });
  const presetId = PresetIdSchema.safeParse(id);
  if (!presetId.success) return notFound();
  const index = rows.findIndex((row) => row.id === id);
  if (method === 'DELETE') {
    if (index !== -1) rows.splice(index, 1);
    save();
    return Response.json({ id });
  }
  if (method === 'PUT') {
    const schema = path === 'environments' ? SaveEnvironmentSchema : SaveRepositorySchema;
    const parsed = schema.safeParse(body);
    if (!parsed.success) return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
    const row = { ...parsed.data, id: presetId.data };
    if (index === -1 && rows.length >= MAX_SESSION_PRESETS_PER_KIND) {
      return Response.json({ code: 'PRESET_LIMIT_REACHED' }, { status: 409 });
    }
    if (index === -1) rows.push(row);
    else rows[index] = row;
    save();
    return Response.json(row);
  }
  return notFound();
}
