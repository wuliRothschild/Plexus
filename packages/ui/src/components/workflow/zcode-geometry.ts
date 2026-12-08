import {
  STATION_PITCH,
  STATION_WIDTH,
  type StepRunStatus,
  type TimelineArc,
  type TimelineBand,
  type TimelineInk,
  type TimelineLayout,
  type TimelinePill,
  type TimelineRail,
  type TimelineStation,
} from "@plexus/workflow-engine/projections";

export const MARK_X = 17;
export const RAIL_ROW = 24;
export const ARC_LANE = 14;
export const ARC_BASE = 26;
export const TERMINAL_PITCH = 10;
export const PILL_HEIGHT = 32;
export const PILL_GAP = 6;
export const HEAD_ROW = 24;
export const TAIL_STUB = 40;
export const FORK_BACK = 16;
export const MERGE_BACK = 10;
export const BAND_TAIL = 4;
export const BAND_STUB = 6;
export const PIN_LIMIT = 5;

export interface FillFrameBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  start?: number;
}

export interface PillPartition {
  pinned: TimelinePill[];
  overflow: TimelinePill[];
  counts: Record<"done" | "running" | "failed" | "pending", number>;
}

export function stationX(index: number, inset = 0): number {
  return index * STATION_PITCH + inset;
}

export function lampX(index: number, inset = 0): number {
  return stationX(index, inset) + MARK_X;
}

export function bandAt<T extends { from: number; to: number }>(
  bands: readonly T[],
  index: number,
): T | undefined {
  return bands.find((band) => band.from <= index && index <= band.to);
}

export function bandForkX(band: Pick<TimelineBand, "from">, inset = 0): number {
  return band.from === 0 ? BAND_TAIL : stationX(band.from, inset) - FORK_BACK;
}

export function bandMergeX(band: Pick<TimelineBand, "join" | "to">, inset = 0): number {
  return band.join === undefined
    ? stationX(band.to, inset) + STATION_WIDTH + BAND_STUB
    : stationX(band.join, inset) - MERGE_BACK;
}

export function arcEnds(
  arc: Pick<TimelineArc, "air" | "from" | "to">,
  bands: readonly TimelineBand[],
  stations: readonly Pick<TimelineStation, "track">[],
): { inTrack: boolean; fromBand: boolean; toBand: boolean } {
  const source = bandAt(bands, arc.from);
  const target = bandAt(bands, arc.to);
  const trackOf = (i: number) => stations[i]?.track ?? 0;
  const inTrack =
    source !== undefined &&
    source === target &&
    trackOf(arc.from) === arc.air &&
    trackOf(arc.to) === arc.air;
  return {
    fromBand: !inTrack && source !== undefined,
    inTrack,
    toBand: !inTrack && target !== undefined,
  };
}

export function arcTerminalOffsets(
  arcs: readonly TimelineArc[],
  bands: readonly TimelineBand[],
  stations: readonly Pick<TimelineStation, "track">[],
): { takeoff: number[]; landing: number[] } {
  const takeoff = arcs.map(() => 0);
  const landing = arcs.map(() => 0);
  type Terminal = {
    arc: number;
    end: "takeoff" | "landing";
    side: -1 | 1;
    lane: number;
  };
  const byStation = new Map<number, Terminal[]>();
  const add = (station: number, item: Terminal) => {
    const list = byStation.get(station) ?? [];
    list.push(item);
    byStation.set(station, list);
  };
  arcs.forEach((arc, idx) => {
    const ends = arcEnds(arc, bands, stations);
    if (!ends.fromBand) {
      add(arc.from, { arc: idx, end: "takeoff", lane: arc.lane, side: arc.to > arc.from ? 1 : -1 });
    }
    if (!ends.toBand) {
      add(arc.to, { arc: idx, end: "landing", lane: arc.lane, side: arc.from > arc.to ? 1 : -1 });
    }
  });
  for (const list of byStation.values()) {
    list.sort(
      (a, b) => a.side - b.side || (a.side < 0 ? a.lane - b.lane : b.lane - a.lane),
    );
    list.forEach((t, k) => {
      const offset = (k - (list.length - 1) / 2) * TERMINAL_PITCH;
      if (t.end === "takeoff") takeoff[t.arc] = offset;
      else landing[t.arc] = offset;
    });
  }
  return { takeoff, landing };
}

export function shortModelName(model?: string): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  const base = slash !== -1 ? model.slice(slash + 1) : model;
  const option = base.indexOf("$");
  return option > 0 ? base.slice(0, option) : base;
}

export function partitionStationPills(station: TimelineStation): PillPartition | undefined {
  if (station.pills.length <= PIN_LIMIT) return undefined;
  const counts: Record<"done" | "running" | "failed" | "pending", number> = {
    done: 0,
    running: 0,
    failed: 0,
    pending: 0,
  };
  const pinned = station.pills.slice(0, PIN_LIMIT - 1);
  const overflow = station.pills.slice(PIN_LIMIT - 1);
  for (const p of overflow) {
    const st: StepRunStatus = p.status ?? "pending";
    counts[st] += 1;
  }
  return { pinned, overflow, counts };
}

export function stationPillsHeight(station: TimelineStation): number {
  const part = partitionStationPills(station);
  const count = part === undefined ? station.pills.length : part.pinned.length + 1;
  return count === 0 ? 0 : count * PILL_HEIGHT + (count - 1) * PILL_GAP;
}

export function fillFramePath(box: FillFrameBox, radius = 8): string {
  const x0 = box.x0 + 0.5;
  const y0 = box.y0 + 0.5;
  const x1 = box.x1 - 0.5;
  const y1 = box.y1 - 0.5;
  const r = Math.max(0, Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2));
  const start = Math.min(Math.max(box.start ?? x0 + r, x0 + r), x1 - r);
  return [
    `M${start},${y0}`,
    `H${x1 - r}`,
    `Q${x1},${y0} ${x1},${y0 + r}`,
    `V${y1 - r}`,
    `Q${x1},${y1} ${x1 - r},${y1}`,
    `H${x0 + r}`,
    `Q${x0},${y1} ${x0},${y1 - r}`,
    `V${y0 + r}`,
    `Q${x0},${y0} ${x0 + r},${y0}`,
    `H${start}`,
  ].join(" ");
}

export function buildBandRailSegments(
  rails: readonly TimelineRail[],
  bands: readonly TimelineBand[],
  stations: readonly TimelineStation[],
  layout: TimelineLayout,
): Array<{
  key: string;
  kind: string;
  from?: number;
  to?: number;
  ink: TimelineInk;
  d: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  chevrons?: { x: number; y: number };
}> {
  const mainY = layout.rowY[0]!;
  const yOf = (track: number) => layout.rowY[track] ?? mainY;
  const xLamp = (i: number) => lampX(i, layout.inset);
  const xFork = (band: TimelineBand) => bandForkX(band, layout.inset);
  const xMerge = (band: TimelineBand) => bandMergeX(band, layout.inset);
  const trackOf = (i: number) => stations[i]?.track ?? 0;

  const flat = (x1: number, x2: number, y: number) => ({
    d: `M${x1},${y} H${x2}`,
    start: { x: x1, y },
    end: { x: x2, y },
  });
  const forkCurve = (band: TimelineBand, track: number, firstStation: number) => {
    const x = xFork(band) - 8 * (track - 1);
    const y = yOf(track);
    return {
      d: `M${x},${mainY} Q${x + 8},${mainY} ${x + 8},${mainY - 8} V${y + 8} Q${x + 8},${y} ${x + 16},${y} H${xLamp(firstStation) - 8}`,
      start: { x, y: mainY },
      end: { x: xLamp(firstStation) - 8, y },
    };
  };
  const mergeCurve = (band: TimelineBand, track: number, lastStation: number) => {
    const x = xMerge(band) - 8 * (band.tracks.length - 1 - track);
    const y = yOf(track);
    return {
      d: `M${xLamp(lastStation) + 8},${y} H${x - 8} Q${x},${y} ${x},${y + 8} V${mainY - 8} Q${x},${mainY} ${x + 8},${mainY}`,
      start: { x: xLamp(lastStation) + 8, y },
      end: { x: x + 8, y: mainY },
    };
  };

  const out: Array<{
    key: string;
    kind: string;
    from?: number;
    to?: number;
    ink: TimelineInk;
    d: string;
    start: { x: number; y: number };
    end: { x: number; y: number };
    chevrons?: { x: number; y: number };
  }> = [];

  for (const band of bands) {
    const mainTrack = band.tracks[0];
    if (mainTrack && band.pred === undefined) {
      const first = mainTrack.stations[0]!;
      out.push({
        ...flat(xFork(band) - 4, xLamp(first) - 8, mainY),
        ink: mainTrack.entry,
        key: `tail:${band.from}`,
        kind: "tail",
        to: first,
      });
      band.tracks.forEach((tr, idx) => {
        if (idx === 0) return;
        const firstSt = tr.stations[0]!;
        out.push({
          ...forkCurve(band, idx, firstSt),
          ink: tr.entry,
          key: `fork:${band.from}:${idx}`,
          kind: "fork",
          to: firstSt,
        });
      });
    }
    if (mainTrack && band.join === undefined) {
      const last = mainTrack.stations[mainTrack.stations.length - 1]!;
      out.push({
        ...flat(xLamp(last) + 8, xMerge(band) + 6, mainY),
        ink: mainTrack.exit,
        key: `stub:${band.to}`,
        kind: "stub",
        from: last,
      });
      band.tracks.forEach((tr, idx) => {
        if (idx === 0) return;
        const lastSt = tr.stations[tr.stations.length - 1]!;
        out.push({
          ...mergeCurve(band, idx, lastSt),
          ink: tr.exit,
          key: `merge:${band.to}:${idx}`,
          kind: "merge",
          from: lastSt,
        });
      });
    }
  }

  for (const rail of rails) {
    if (rail.kind === "twin") continue;
    if (rail.kind === "fork") {
      const band = bandAt(bands, rail.to);
      if (!band) continue;
      out.push({
        from: rail.from,
        to: rail.to,
        ink: rail.ink,
        key: `${rail.from}>${rail.to}`,
        ...forkCurve(band, trackOf(rail.to), rail.to),
        kind: "fork",
      });
      continue;
    }
    if (rail.kind === "merge") {
      const band = bandAt(bands, rail.from);
      if (!band) continue;
      out.push({
        from: rail.from,
        to: rail.to,
        ink: rail.ink,
        key: `${rail.from}>${rail.to}`,
        ...mergeCurve(band, trackOf(rail.from), rail.from),
        kind: "merge",
      });
      continue;
    }
    const bFrom = bandAt(bands, rail.from);
    const bTo = bandAt(bands, rail.to);
    if (bFrom && bTo && bFrom !== bTo) {
      out.push({
        from: rail.from,
        to: rail.to,
        ink: rail.ink,
        key: `${rail.from}>${rail.to}`,
        kind: "band-bridge",
        ...flat(xMerge(bFrom), xFork(bTo), mainY),
      });
      continue;
    }
    const y = yOf(trackOf(rail.from));
    const x1 = xLamp(rail.from) + 8;
    const x2 = xLamp(rail.to) - 8;
    if (rail.kind === "stream") {
      const mid = (x1 + x2) / 2;
      out.push({
        from: rail.from,
        to: rail.to,
        ink: rail.ink,
        key: `${rail.from}>${rail.to}`,
        kind: "stream",
        chevrons: { x: mid, y },
        d: `M${x1},${y} H${mid - 11} M${mid + 11},${y} H${x2}`,
        start: { x: x1, y },
        end: { x: x2, y },
      });
      continue;
    }
    out.push({
      from: rail.from,
      to: rail.to,
      ink: rail.ink,
      key: `${rail.from}>${rail.to}`,
      kind: "plain",
      ...flat(x1, x2, y),
    });
  }

  return out;
}
