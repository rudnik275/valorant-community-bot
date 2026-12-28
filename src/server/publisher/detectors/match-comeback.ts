import type { Detector, DetectedEvent, DetectorDeps, MatchRecord } from '../types.ts';
import { decodeRounds } from '../../lib/match-codec.ts';
import { hasMatchEvent, getCommunityRoster } from '../../db/queries.ts';

const MIN_DEFICIT = 8;

export interface Deficit {
  playerTeam: string;
  /** Biggest gap the winners were behind by; 0 when they never trailed. */
  maxDeficit: number;
  /** Score at that gap — the earliest such point when several tie. */
  displayedPoint: { player: number; opponent: number };
  playerScore: number;
  opponentScore: number;
}

/**
 * How far behind the winners fell, from the round-by-round winners. Shared with
 * the year digest, which reads the matches themselves: matches stored before
 * this detector existed have no event.
 *
 * Null when no team's round wins match `roundsWon` (corrupt data).
 */
export function findDeficit(rounds: Array<{ r: number; w: string }>, roundsWon: number | null): Deficit | null {
  const winsByTeam = new Map<string, number>();
  for (const r of rounds) winsByTeam.set(r.w, (winsByTeam.get(r.w) ?? 0) + 1);
  const playerTeam = [...winsByTeam].find(([, count]) => count === roundsWon)?.[0];
  if (!playerTeam) return null;

  let playerScore = 0;
  let opponentScore = 0;
  let maxDeficit = 0;
  let displayedPoint = { player: 0, opponent: 0 };
  for (const r of rounds.slice().sort((a, b) => a.r - b.r)) {
    if (r.w === playerTeam) playerScore++;
    else opponentScore++;
    if (opponentScore - playerScore > maxDeficit) {
      maxDeficit = opponentScore - playerScore;
      displayedPoint = { player: playerScore, opponent: opponentScore };
    }
  }
  return { playerTeam, maxDeficit, displayedPoint, playerScore, opponentScore };
}

export const matchComebackDetector: Detector = {
  type: 'match_comeback',
  detect: async (record: MatchRecord, _prev: MatchRecord[], deps?: DetectorDeps): Promise<DetectedEvent[]> => {
    if (record.result !== 'win') return [];
    if (!record.rounds_compact) return [];
    if (!record.match_id) return [];

    // Only rounds with a known winning team participate in comeback scoring.
    const rounds = decodeRounds(record.rounds_compact).filter(
      (r): r is { r: number; w: string; c?: string } => typeof r.w === 'string' && r.w !== '',
    );
    if (rounds.length === 0) return [];

    // Idempotency guard: skip if a match_comeback event already exists for this
    // match. Without this, every community winner's scan would emit a separate
    // event for the same match (spamming the chat with N copies of the same
    // "comeback" message).
    if (await hasMatchEvent(deps!.db, 'match_comeback', record.match_id)) return [];

    const comeback = findDeficit(rounds, record.team_rounds_won ?? null);
    if (!comeback) return [];
    const { playerTeam, maxDeficit, displayedPoint, playerScore, opponentScore } = comeback;

    if (maxDeficit < MIN_DEFICIT) return [];

    // Collect community members on the winning team. The current record's puuid
    // is always one of them (it's the player whose scan triggered detection and
    // record.result === 'win'). When other community members are on the LOSING
    // team they aren't congratulated for the comeback — only winners go into
    // the payload list. Losing-side community members never reach this branch
    // anyway because their own record has result='loss' and bails out above.
    const rosterRows = await getCommunityRoster(deps!.db, record.match_id, playerTeam);

    const communityPlayers = rosterRows.map((r) => ({
      puuid: r.riot_puuid,
      name: r.riot_name ?? '',
      tag: r.riot_tag ?? '',
      agent: r.agent ?? undefined,
    }));

    return [{
      type: 'match_comeback',
      riot_puuid: record.riot_puuid ?? '',
      match_id: record.match_id,
      payload: {
        max_deficit: maxDeficit,
        deficit_score_player: displayedPoint.player,
        deficit_score_opponent: displayedPoint.opponent,
        final_score_player: playerScore,
        final_score_opponent: opponentScore,
        community_players: communityPlayers,
      },
    }];
  },
};
