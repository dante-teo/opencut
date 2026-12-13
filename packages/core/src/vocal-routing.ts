export type VocalInput = { kind: 'clip' | 'stem' | 'track'; id: string };
export type VocalRoute<Effect = unknown> = {
  id: string;
  enabled?: boolean | undefined;
  input: VocalInput;
  role: 'vocal' | 'accompaniment';
  offsetSamples?: number | undefined;
  gainDb?: number | undefined;
  automation?: readonly { sample: number; db: number }[] | undefined;
  pan?: number | undefined;
  effects?: readonly Effect[] | undefined;
  busId?: string | undefined;
  send?: { busId: string; gainDb: number } | undefined;
};

/** Each path identifies one audible timeline occurrence, after stem replacement. */
export type VocalPath = {
  clipId: string;
  trackId: string;
  stemId?: string | undefined;
  channels: number;
  busId?: string | undefined;
  automatic?: boolean | undefined;
};

export type VocalBus = { id: string; outputBusId?: string | undefined };

function invalid(code: string, path: string): never {
  throw new Error(`${code}: ${path}`);
}

function bounded(value: number, low: number, high: number, path: string) {
  if (!Number.isFinite(value) || value < low || value > high)
    invalid('INVALID_REQUEST', path);
  return value;
}

/** Resolve ownership against verified render inputs. No source or project mutation. */
export function resolveVocalRoutes<Effect>(
  routes: readonly VocalRoute<Effect>[],
  paths: readonly VocalPath[],
  buses: readonly VocalBus[],
  headroomDb = 3,
) {
  bounded(headroomDb, 0, 12, 'headroomDb');
  const busById = new Map<string, VocalBus>();
  for (const bus of buses) {
    if (!bus.id || busById.has(bus.id))
      invalid('DUPLICATE_ROUTE', `buses.${bus.id}`);
    busById.set(bus.id, bus);
  }
  const checked = new Set<string>();
  for (const bus of buses) {
    const visiting = new Set<string>();
    let current: string | undefined = bus.id;
    while (current !== undefined && !checked.has(current)) {
      if (visiting.has(current)) invalid('ROUTE_CYCLE', `buses.${current}`);
      visiting.add(current);
      const entry = busById.get(current);
      if (!entry) invalid('UNKNOWN_ID', `buses.${current}`);
      current = entry.outputBusId;
    }
    for (const id of visiting) checked.add(id);
  }
  // A replacement owns the original occurrence even when its individual
  // components are routed separately or left on their authored paths.
  const occurrences = new Map<string, Set<string | undefined>>();
  for (const path of paths) {
    const components =
      occurrences.get(path.clipId) ?? new Set<string | undefined>();
    if (
      components.has(path.stemId) ||
      components.has(undefined) ||
      (path.stemId === undefined && components.size > 0)
    ) {
      invalid('DUPLICATE_ROUTE', `clips.${path.clipId}`);
    }
    components.add(path.stemId);
    occurrences.set(path.clipId, components);
  }
  const owners = new Map<number, string>();
  const ids = new Set<string>();
  const roles = new Set<string>();
  const returns = new Set<string>();
  const resolved = routes.map((route, index) => {
    const field = `routes[${index}]`;
    if (!route.id || ids.has(route.id))
      invalid('DUPLICATE_ROUTE', `${field}.id`);
    ids.add(route.id);
    if (route.role !== 'vocal' && route.role !== 'accompaniment')
      invalid('INVALID_REQUEST', `${field}.role`);
    roles.add(route.role);
    if (
      !route.input.id ||
      !['clip', 'stem', 'track'].includes(route.input.kind)
    )
      invalid('UNKNOWN_ID', `${field}.input`);
    const offsetSamples = route.offsetSamples ?? 0;
    if (!Number.isSafeInteger(offsetSamples))
      invalid('INVALID_REQUEST', `${field}.offsetSamples`);
    const gainDb = bounded(route.gainDb ?? 0, -96, 24, `${field}.gainDb`);
    const pan = bounded(route.pan ?? 0, -1, 1, `${field}.pan`);
    const automation = route.automation ?? [];
    let previous = -1;
    for (const [keyIndex, key] of automation.entries()) {
      if (
        !Number.isSafeInteger(key.sample) ||
        key.sample <= previous ||
        !Number.isFinite(key.db) ||
        key.db < -96 ||
        key.db > 24
      )
        invalid('INVALID_AUTOMATION', `${field}.automation[${keyIndex}]`);
      previous = key.sample;
    }
    if ((route.effects?.length ?? 0) > 12)
      invalid('INVALID_REQUEST', `${field}.effects`);
    if (route.busId !== undefined && !busById.has(route.busId))
      invalid('UNKNOWN_ID', `${field}.busId`);
    if (route.send) {
      if (!busById.has(route.send.busId))
        invalid('UNKNOWN_ID', `${field}.send.busId`);
      bounded(route.send.gainDb, -96, 0, `${field}.send.gainDb`);
    }
    const enabled = route.enabled ?? true;
    const inputs = paths.flatMap((path, pathIndex) => {
      const identity =
        route.input.kind === 'clip'
          ? path.clipId
          : route.input.kind === 'track'
            ? path.trackId
            : path.stemId;
      if (identity !== route.input.id) return [];
      const busId = enabled ? (route.busId ?? path.busId) : path.busId;
      if (busId !== undefined && !busById.has(busId))
        invalid('UNKNOWN_ID', `${field}.busId`);
      if (enabled) {
        if (path.channels !== 1 && path.channels !== 2)
          invalid('UNSUPPORTED_LAYOUT', `${field}.input`);
        if (path.automatic || owners.has(pathIndex))
          invalid('DUPLICATE_ROUTE', `${field}.input`);
        if (route.send && route.send.busId === busId)
          invalid('ROUTE_CYCLE', `${field}.send.busId`);
        if (route.send) returns.add(route.send.busId);
        owners.set(pathIndex, route.id);
      }
      return [
        {
          pathIndex,
          clipId: path.clipId,
          trackId: path.trackId,
          stemId: path.stemId,
          busId,
          channels: path.channels,
        },
      ];
    });
    if (!inputs.length) invalid('UNKNOWN_ID', `${field}.input.id`);
    return {
      ...route,
      enabled,
      offsetSamples,
      gainDb,
      pan,
      automation,
      effects: route.effects ?? [],
      inputs,
    };
  });
  if (!roles.has('vocal') || !roles.has('accompaniment'))
    invalid('INVALID_REQUEST', 'routes requires both roles');
  const direct = paths.map((path) => path.busId);
  for (const route of resolved)
    if (route.enabled) {
      for (const input of route.inputs) direct[input.pathIndex] = input.busId;
    }
  for (const busId of direct) {
    if (busId !== undefined && returns.has(busId))
      invalid(
        'DUPLICATE_ROUTE',
        `buses.${busId} receives both direct and send audio`,
      );
  }
  return {
    routes: resolved,
    headroomDb,
    unchangedPathIndices: paths.flatMap((_, index) =>
      owners.has(index) ? [] : [index],
    ),
  };
}
