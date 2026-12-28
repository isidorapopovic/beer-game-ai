import { useState, type FormEvent } from "react";
import { getParticipantContext } from "../agent/participantContext.ts";
import {
  createMultiplayerRoom,
  fetchRoleView,
  fetchRoomSummary,
  joinMultiplayerRoom,
  type CanonicalRole,
  type ControllerType,
  type PublicRoomSummary,
  type RoleProjectedView,
  type StoredPlayerSession,
  type VisibilityMode,
} from "../game/multiplayerClient.ts";
import { CANONICAL_ROLES, ROLE_LABELS } from "./bullwhipMetrics.ts";

const QUICK_DEMO_DEMAND = [4, 4, 8, 8];
const STANDARD_DEMAND = [4, 4, 4, 4, 8, 8, 8, 8, 8, 8];

type MultiplayerLobbyProps = {
  participantLabel: string;
  onParticipantLabelChange: (value: string) => void;
  participantError: string;
  existingSession: StoredPlayerSession | null;
  onResumeExisting: () => void;
  onClearExisting: () => void;
  onEnterRoom: (session: StoredPlayerSession, initialView: RoleProjectedView) => void;
};

export function MultiplayerLobby({
  participantLabel,
  onParticipantLabelChange,
  participantError,
  existingSession,
  onResumeExisting,
  onClearExisting,
  onEnterRoom,
}: MultiplayerLobbyProps) {
  const [hostRole, setHostRole] = useState<CanonicalRole>("retailer");
  const [roles, setRoles] = useState<Record<CanonicalRole, ControllerType>>({
    retailer: "human",
    wholesaler: "human",
    distributor: "ai",
    factory: "ai",
  });
  const [visibilityMode, setVisibilityMode] = useState<VisibilityMode>("role_scoped");
  const [horizonWeeks, setHorizonWeeks] = useState<"4" | "10">("10");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const [foundRoom, setFoundRoom] = useState<PublicRoomSummary | null>(null);
  const [selectedJoinRole, setSelectedJoinRole] = useState<CanonicalRole | "">("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState("");

  function handleHostRoleChange(nextHostRole: CanonicalRole) {
    setHostRole(nextHostRole);
    setRoles((prev) => ({
      ...prev,
      [nextHostRole]: "human",
    }));
  }

  function handleRoleControllerChange(role: CanonicalRole, controller: ControllerType) {
    if (role === hostRole) return;
    setRoles((prev) => ({
      ...prev,
      [role]: controller,
    }));
  }

  async function handleCreateRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || participantError) return;
    setCreating(true);
    setCreateError("");

    try {
      const participant = getParticipantContext(participantLabel);
      const effectiveRoles: Record<CanonicalRole, ControllerType> = {
        ...roles,
        [hostRole]: "human",
      };
      const demandSequence = horizonWeeks === "4" ? QUICK_DEMO_DEMAND : STANDARD_DEMAND;
      const created = await createMultiplayerRoom({
        roles: effectiveRoles,
        visibilityMode,
        host: {
          role: hostRole,
          participant,
        },
        demandSequence,
      });

      if (!created.playerToken || !created.hostRole) {
        throw new Error("Server did not issue a host session token.");
      }

      const session: StoredPlayerSession = {
        roomId: created.game.id,
        joinCode: created.game.joinCode ?? null,
        role: created.hostRole,
        playerToken: created.playerToken,
      };
      const view = await fetchRoleView({
        roomIdOrCode: session.joinCode ?? session.roomId,
        playerToken: session.playerToken,
      });
      onEnterRoom(session, view);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "Could not create multiplayer room.");
    } finally {
      setCreating(false);
    }
  }

  async function handleFindRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = joinCodeInput.trim().toUpperCase();
    if (!cleaned) {
      setLookupError("Enter a 6-character join code.");
      return;
    }

    setLookingUp(true);
    setLookupError("");
    setJoinError("");
    setFoundRoom(null);
    setSelectedJoinRole("");

    try {
      const summary = await fetchRoomSummary(cleaned);
      setFoundRoom(summary);
      const firstOpenRole = summary.participants.find(
        (participant) => participant.controllerType === "human" && !participant.claimed,
      );
      setSelectedJoinRole(firstOpenRole ? firstOpenRole.role : "");
    } catch (error) {
      setLookupError(error instanceof Error ? error.message : "Room not found.");
    } finally {
      setLookingUp(false);
    }
  }

  async function handleJoinRoom() {
    if (!foundRoom || !selectedJoinRole || joining || participantError) return;
    setJoining(true);
    setJoinError("");

    try {
      const participant = getParticipantContext(participantLabel);
      const joined = await joinMultiplayerRoom({
        roomIdOrCode: foundRoom.game.joinCode ?? foundRoom.game.id,
        role: selectedJoinRole,
        participant,
      });
      const session: StoredPlayerSession = {
        roomId: joined.game.id,
        joinCode: joined.game.joinCode ?? null,
        role: joined.participant.role,
        playerToken: joined.playerToken,
      };
      const view = await fetchRoleView({
        roomIdOrCode: session.joinCode ?? session.roomId,
        playerToken: session.playerToken,
      });
      onEnterRoom(session, view);
    } catch (error) {
      setJoinError(error instanceof Error ? error.message : "Could not join room.");
    } finally {
      setJoining(false);
    }
  }

  return (
    <section className="mp-lobby" aria-label="Multiplayer lobby">
      <div className="mp-lobby-header">
        <div>
          <p className="eyebrow">Lockstep multiplayer rooms</p>
          <h2>Play across the 4-tier supply chain</h2>
          <p className="mp-lead">
            Create a room with any mix of human players and AI policies, or join an existing room using a shareable join code.
          </p>
        </div>
      </div>

      <section className="scenario-panel" aria-label="Player display name">
        <label htmlFor="mp-participant-label">Your display name (optional)</label>
        <input
          id="mp-participant-label"
          type="text"
          value={participantLabel}
          autoComplete="off"
          placeholder="e.g. Retailer Ana"
          onChange={(event) => onParticipantLabelChange(event.target.value)}
          aria-invalid={Boolean(participantError)}
          aria-describedby="mp-participant-help"
          disabled={creating || joining}
        />
        <p id="mp-participant-help">Use a nickname and avoid personal details. Your browser stores a session token so refreshing restores your exact seat.</p>
        {participantError && <p className="inline-error" role="alert">{participantError}</p>}
      </section>

      {existingSession && (
        <section className="mp-resume-banner" aria-label="Active room session found">
          <div>
            <p className="eyebrow">Saved session detected</p>
            <p>
              Room <strong>{existingSession.joinCode ?? existingSession.roomId}</strong> as{" "}
              <strong>{ROLE_LABELS[existingSession.role as CanonicalRole] ?? existingSession.role}</strong>
            </p>
          </div>
          <div className="mp-resume-actions">
            <button type="button" onClick={onResumeExisting}>
              Resume room
            </button>
            <button type="button" className="mp-secondary-btn" onClick={onClearExisting}>
              Forget session
            </button>
          </div>
        </section>
      )}

      <div className="mp-lobby-grid">
        <form className="mp-card" onSubmit={handleCreateRoom} noValidate>
          <div className="section-heading">
            <div>
              <p className="eyebrow">Host a session</p>
              <h3>Create a Multiplayer Room</h3>
            </div>
          </div>

          <div className="mp-field-row">
            <label htmlFor="mp-host-role">Your role</label>
            <select
              id="mp-host-role"
              value={hostRole}
              onChange={(event) => handleHostRoleChange(event.target.value as CanonicalRole)}
              disabled={creating}
            >
              {CANONICAL_ROLES.map((role) => (
                <option key={role} value={role}>
                  {ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </div>

          <div className="mp-field-row">
            <label htmlFor="mp-visibility-mode">Visibility mode</label>
            <select
              id="mp-visibility-mode"
              value={visibilityMode}
              onChange={(event) => setVisibilityMode(event.target.value as VisibilityMode)}
              disabled={creating}
            >
              <option value="role_scoped">Role-Scoped (blind classic Beer Game)</option>
              <option value="full_visibility">Full Visibility (open classroom view)</option>
            </select>
          </div>

          <div className="mp-field-row">
            <label htmlFor="mp-horizon">Game length</label>
            <select
              id="mp-horizon"
              value={horizonWeeks}
              onChange={(event) => setHorizonWeeks(event.target.value as "4" | "10")}
              disabled={creating}
            >
              <option value="10">Standard (10 rounds)</option>
              <option value="4">Quick demo (4 rounds)</option>
            </select>
          </div>

          <fieldset className="mp-role-fieldset">
            <legend>Role assignments (Human vs. AI policy)</legend>
            <div className="mp-role-grid">
              {CANONICAL_ROLES.map((role) => {
                const isHost = role === hostRole;
                return (
                  <div className="mp-role-slot" key={role}>
                    <div>
                      <strong>{ROLE_LABELS[role]}</strong>
                      <span className="mp-role-sub">
                        {isHost ? "Host seat (you)" : roles[role] === "ai" ? "base_stock_anchor_v1" : "Open for join code"}
                      </span>
                    </div>
                    {isHost ? (
                      <span className="mp-badge mp-badge-human">Human (You)</span>
                    ) : (
                      <select
                        aria-label={`${ROLE_LABELS[role]} controller`}
                        value={roles[role]}
                        onChange={(event) =>
                          handleRoleControllerChange(role, event.target.value as ControllerType)
                        }
                        disabled={creating}
                      >
                        <option value="human">Human</option>
                        <option value="ai">AI policy</option>
                      </select>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          {createError && <p className="inline-error" role="alert">{createError}</p>}

          <button type="submit" disabled={creating || Boolean(participantError)}>
            {creating ? "Creating room..." : "Create room"} <span aria-hidden="true">→</span>
          </button>
        </form>

        <section className="mp-card" aria-labelledby="mp-join-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Enter a room</p>
              <h3 id="mp-join-heading">Join a Room</h3>
            </div>
          </div>

          <form className="mp-join-lookup" onSubmit={handleFindRoom} noValidate>
            <label htmlFor="mp-join-code">Join code</label>
            <div className="mp-join-input-row">
              <input
                id="mp-join-code"
                type="text"
                maxLength={6}
                placeholder="ABC234"
                value={joinCodeInput}
                onChange={(event) => {
                  setJoinCodeInput(event.target.value.toUpperCase());
                  setLookupError("");
                }}
                disabled={lookingUp || joining}
              />
              <button type="submit" className="mp-secondary-btn" disabled={lookingUp || joining}>
                {lookingUp ? "Finding..." : "Find room"}
              </button>
            </div>
          </form>

          {lookupError && <p className="inline-error" role="alert">{lookupError}</p>}

          {foundRoom && (
            <div className="mp-found-room">
              <div className="mp-found-meta">
                <span>
                  Code: <strong>{foundRoom.game.joinCode}</strong>
                </span>
                <span>
                  Round {foundRoom.game.currentRound} / {foundRoom.game.totalRounds}
                </span>
                <span className="mp-badge">
                  {foundRoom.game.visibilityMode === "full_visibility" ? "Full visibility" : "Role-scoped"}
                </span>
              </div>

              <fieldset className="mp-role-fieldset">
                <legend>Pick an open role</legend>
                <div className="mp-role-grid">
                  {foundRoom.participants.map((participant) => {
                    const isOpen = participant.controllerType === "human" && !participant.claimed;
                    const isSelected = selectedJoinRole === participant.role;
                    return (
                      <label
                        key={participant.role}
                        className={`mp-join-seat ${isOpen ? "mp-join-seat-open" : "mp-join-seat-locked"} ${isSelected ? "mp-join-seat-selected" : ""}`}
                      >
                        <input
                          type="radio"
                          name="join-role"
                          value={participant.role}
                          disabled={!isOpen || joining}
                          checked={isSelected}
                          onChange={() => setSelectedJoinRole(participant.role)}
                        />
                        <span className="mp-join-seat-body">
                          <strong>{ROLE_LABELS[participant.role]}</strong>
                          <span className="mp-role-sub">
                            {participant.controllerType === "ai"
                              ? participant.policyName ?? "AI policy"
                              : participant.claimed
                                ? participant.displayLabel ?? "Player joined"
                                : "Available seat"}
                          </span>
                        </span>
                        <span
                          className={`mp-badge ${participant.controllerType === "ai" ? "mp-badge-ai" : participant.claimed ? "mp-badge-claimed" : "mp-badge-open"}`}
                        >
                          {participant.controllerType === "ai"
                            ? "AI"
                            : participant.claimed
                              ? "Claimed"
                              : "Open"}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              {joinError && <p className="inline-error" role="alert">{joinError}</p>}

              <button
                type="button"
                onClick={handleJoinRoom}
                disabled={!selectedJoinRole || joining || Boolean(participantError)}
              >
                {joining ? "Joining..." : "Join selected role"} <span aria-hidden="true">→</span>
              </button>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
