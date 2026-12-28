import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  fetchAnalyticsBenchmarks,
  fetchRoleView,
  submitMultiplayerMove,
  subscribeToRoomEvents,
  type AnalyticsBenchmarksResponse,
  type CanonicalRole,
  type RoleProjectedView,
  type RoomEvent,
  type StoredPlayerSession,
} from "../game/multiplayerClient.ts";
import {
  CANONICAL_ROLES,
  ROLE_LABELS,
  computeSupplyChainBullwhip,
  findMatchingCohort,
} from "./bullwhipMetrics.ts";

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

type ConnectionState = "connecting" | "live" | "reconnecting";

type MultiplayerTurnViewProps = {
  session: StoredPlayerSession;
  initialView: RoleProjectedView;
  onLeaveRoom: () => void;
};

function formatRatio(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(2)}×`;
}

function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return currency.format(value);
}

export function MultiplayerTurnView({
  session,
  initialView,
  onLeaveRoom,
}: MultiplayerTurnViewProps) {
  const [view, setView] = useState<RoleProjectedView>(initialView);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [orderInput, setOrderInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [optimisticLockedOrder, setOptimisticLockedOrder] = useState<number | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [eventNotice, setEventNotice] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [benchmarks, setBenchmarks] = useState<AnalyticsBenchmarksResponse | null>(null);
  const [benchmarksLoading, setBenchmarksLoading] = useState(false);

  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const fetchedBenchmarksForRoomRef = useRef<string | null>(null);
  const roomIdOrCode = session.joinCode ?? session.roomId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setView(initialView);
    setOptimisticLockedOrder(null);
    setSubmitError("");
    setOrderInput("");
  }, [initialView.game.id]);

  const refreshView = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      const latest = await fetchRoleView({
        roomIdOrCode,
        playerToken: session.playerToken,
      });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setView(latest);
      if (latest.viewer.hasSubmittedCurrentRound) {
        setOptimisticLockedOrder(latest.viewer.currentRoundOrderPlaced);
      } else {
        setOptimisticLockedOrder(null);
      }
    } catch {
      // Keep the last authoritative projection visible; SSE reconnect will retry.
    }
  }, [roomIdOrCode, session.playerToken]);

  useEffect(() => {
    const unsubscribe = subscribeToRoomEvents({
      roomIdOrCode,
      playerToken: session.playerToken,
      onEvent: (event: RoomEvent) => {
        if (!mountedRef.current) return;
        if (event.type === "connected") {
          setConnectionState("live");
          void refreshView();
          return;
        }

        if (event.type === "player_joined") {
          const joinedLabel = event.displayLabel || "Player";
          const roleName = event.role
            ? (ROLE_LABELS[event.role as CanonicalRole] ?? event.role)
            : "a seat";
          setEventNotice(`${joinedLabel} joined as ${roleName}.`);
          void refreshView();
          return;
        }

        if (event.type === "role_locked_move") {
          const roleName = event.role
            ? (ROLE_LABELS[event.role as CanonicalRole] ?? event.role)
            : "A role";
          setEventNotice(`${roleName} locked in an order for round ${event.roundNumber ?? view.game.currentRound}.`);
          setView((prev) => {
            if (
              event.roundNumber !== prev.game.currentRound ||
              !Array.isArray(event.submittedRoles) ||
              !Array.isArray(event.pendingRoles)
            ) {
              return prev;
            }
            return {
              ...prev,
              barrier: {
                roundNumber: event.roundNumber,
                submittedCount: event.submittedCount ?? event.submittedRoles.length,
                requiredCount: event.requiredCount ?? prev.barrier.requiredCount,
                submittedRoles: event.submittedRoles as CanonicalRole[],
                pendingRoles: event.pendingRoles as CanonicalRole[],
                allSubmitted: (event.pendingRoles?.length ?? 1) === 0,
              },
            };
          });
          return;
        }

        if (event.type === "round_advanced") {
          setOptimisticLockedOrder(null);
          setOrderInput("");
          setSubmitError("");
          if (event.status === "completed") {
            setEventNotice("All rounds resolved. Full supply-chain results unlocked.");
          } else {
            setEventNotice(
              `Round ${event.completedRound ?? ""} resolved — now on round ${event.currentRound ?? ""}.`,
            );
          }
          void refreshView();
        }
      },
      onError: () => {
        if (mountedRef.current) {
          setConnectionState("reconnecting");
        }
      },
    });

    return () => {
      unsubscribe();
    };
  }, [roomIdOrCode, session.playerToken, refreshView]);

  const isComplete = view.game.status === "completed";

  useEffect(() => {
    if (!isComplete || fetchedBenchmarksForRoomRef.current === view.game.id) {
      return;
    }
    fetchedBenchmarksForRoomRef.current = view.game.id;
    setBenchmarksLoading(true);
    void fetchAnalyticsBenchmarks()
      .then((result) => {
        if (mountedRef.current) {
          setBenchmarks(result);
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setBenchmarks({ available: false, reason: "Cohort benchmarks are temporarily unavailable." });
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setBenchmarksLoading(false);
        }
      });
  }, [isComplete, view.game.id]);

  const bullwhipReport = useMemo(() => {
    if (!isComplete || !view.fullSnapshot) return null;
    return computeSupplyChainBullwhip(view.fullSnapshot, view.participants);
  }, [isComplete, view.fullSnapshot, view.participants]);

  const viewerRole = view.viewer.role;
  const submittedSet = new Set(view.barrier.submittedRoles);
  if (optimisticLockedOrder !== null && !submittedSet.has(viewerRole)) {
    submittedSet.add(viewerRole);
  }
  const hasLockedOrder = view.viewer.hasSubmittedCurrentRound || optimisticLockedOrder !== null;
  const lockedOrderDisplay = view.viewer.hasSubmittedCurrentRound
    ? view.viewer.currentRoundOrderPlaced
    : optimisticLockedOrder;
  const waitingOnRoles = CANONICAL_ROLES.filter((role) => !submittedSet.has(role));

  async function handleCopyJoinCode() {
    if (!view.game.joinCode) return;
    try {
      await navigator.clipboard.writeText(view.game.joinCode);
      setCopyNotice("Copied!");
      setTimeout(() => {
        if (mountedRef.current) setCopyNotice("");
      }, 2_000);
    } catch {
      setCopyNotice(`Code: ${view.game.joinCode}`);
    }
  }

  async function handleSubmitMove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || hasLockedOrder || isComplete) return;

    const trimmed = orderInput.trim();
    if (trimmed === "") {
      setSubmitError("Enter an order quantity of zero or more.");
      return;
    }
    const quantity = Number(trimmed);
    if (!Number.isFinite(quantity) || quantity < 0) {
      setSubmitError("Order quantity must be a non-negative number.");
      return;
    }

    setSubmitting(true);
    setSubmitError("");
    setOptimisticLockedOrder(quantity);

    try {
      const response = await submitMultiplayerMove({
        roomIdOrCode,
        roundNumber: view.game.currentRound,
        role: viewerRole,
        orderQuantity: quantity,
        playerToken: session.playerToken,
      });
      setOrderInput("");

      if (response.view) {
        requestSeqRef.current += 1;
        setView(response.view);
        if (response.roundResolved) {
          setOptimisticLockedOrder(null);
        }
      } else {
        await refreshView();
      }
    } catch (error) {
      setOptimisticLockedOrder(null);
      setSubmitError(error instanceof Error ? error.message : "Could not submit order.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="mp-turn-view" aria-label="Multiplayer turn dashboard">
      <div className="mp-room-bar">
        <div className="mp-room-meta">
          <div className="mp-join-code-chip">
            <span className="eyebrow">Join code</span>
            <strong>{view.game.joinCode ?? "—"}</strong>
            {view.game.joinCode && (
              <button
                type="button"
                className="mp-copy-btn"
                onClick={handleCopyJoinCode}
              >
                {copyNotice || "Copy"}
              </button>
            )}
          </div>
          <span className="mp-badge">
            {view.game.visibilityMode === "full_visibility" ? "Full visibility" : "Role-scoped"}
          </span>
          <span className="role-label">{ROLE_LABELS[viewerRole]}</span>
          <span
            className={`mp-sse-pill mp-sse-${connectionState}`}
            role="status"
            aria-live="polite"
          >
            {connectionState === "live"
              ? "Live sync"
              : connectionState === "reconnecting"
                ? "Reconnecting…"
                : "Connecting…"}
          </span>
        </div>
        <button type="button" className="mp-secondary-btn" onClick={onLeaveRoom}>
          Leave room
        </button>
      </div>

      <section className="week-banner" aria-labelledby="mp-round-heading">
        <div>
          <p className="eyebrow">Multiplayer operations · {ROLE_LABELS[viewerRole]}</p>
          <h2 id="mp-round-heading">
            Round <span>{view.game.currentRound}</span>
            <span className="week-total"> / {view.game.totalRounds}</span>
          </h2>
        </div>
        <progress
          className="mp-progress"
          aria-label="Room progress"
          max={view.game.totalRounds}
          value={view.game.currentRound}
        />
        <span className="week-status">{isComplete ? "Complete" : "In progress"}</span>
      </section>

      <section className="mp-barrier-section" aria-labelledby="mp-barrier-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Lockstep turn barrier</p>
            <h3 id="mp-barrier-heading">
              {submittedSet.size} / {view.barrier.requiredCount} roles locked in
              {!isComplete && ` for Round ${view.game.currentRound}`}
            </h3>
          </div>
          {eventNotice && (
            <p className="mp-event-notice" aria-live="polite">
              {eventNotice}
            </p>
          )}
        </div>
        <div className="mp-barrier-grid">
          {CANONICAL_ROLES.map((role) => {
            const participant = view.participants.find((entry) => entry.role === role);
            const isLocked = submittedSet.has(role);
            const isSelf = role === viewerRole;
            const seatLabel =
              participant?.controllerType === "ai"
                ? participant.policyName ?? "AI policy"
                : participant?.claimed
                  ? participant.displayLabel ?? "Joined player"
                  : "Waiting for player";
            return (
              <article
                key={role}
                className={`mp-barrier-card ${isLocked ? "mp-barrier-locked" : "mp-barrier-pending"} ${isSelf ? "mp-barrier-self" : ""}`}
              >
                <div className="mp-barrier-top">
                  <strong>
                    {ROLE_LABELS[role]}
                    {isSelf ? " (You)" : ""}
                  </strong>
                  <span className={`mp-badge ${isLocked ? "mp-badge-open" : "mp-badge-waiting"}`}>
                    {isLocked ? "Locked in" : "Waiting"}
                  </span>
                </div>
                <p className="mp-barrier-sub">
                  {participant?.controllerType === "ai" ? "AI" : "Human"} · {seatLabel}
                </p>
              </article>
            );
          })}
        </div>
      </section>

      <section className="dashboard-grid" aria-label="Role-scoped supply chain state">
        <div className="state-column">
          <dl className="metrics-grid">
            <div className="metric metric-demand">
              <dt>Incoming demand</dt>
              <dd>{view.roleState.immediateDownstreamOrder ?? "—"}</dd>
              <span>
                {viewerRole === "retailer" ? "customer demand this round" : "immediate downstream order"}
              </span>
            </div>
            <div className="metric metric-inventory">
              <dt>Your inventory</dt>
              <dd>{view.roleState.inventory}</dd>
              <span>units on hand</span>
            </div>
            <div className="metric metric-backorders">
              <dt>Your backorders</dt>
              <dd>{view.roleState.backorders}</dd>
              <span>units still owed</span>
            </div>
            <div className="metric metric-incoming">
              <dt>Your total cost</dt>
              <dd>{currency.format(view.totals.totalCost)}</dd>
              <span>
                {currency.format(view.totals.totalHoldingCost)} holding · {currency.format(view.totals.totalBackorderCost)} backorder
              </span>
            </div>
          </dl>

          <section className="pipeline" aria-labelledby="mp-pipeline-heading">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Your shipment pipeline</p>
                <h3 id="mp-pipeline-heading">On the way</h3>
              </div>
              <span className="pipeline-delay">{view.game.rules.shippingDelayWeeks}-week delay</span>
            </div>
            {view.roleState.incomingShipments.length === 0 ? (
              <p className="empty-pipeline">No shipments currently in transit</p>
            ) : (
              <ul className="shipment-list">
                {view.roleState.incomingShipments
                  .slice()
                  .sort((a, b) => a.arrivalRound - b.arrivalRound)
                  .map((shipment, index) => (
                    <li key={`${shipment.arrivalRound}-${index}`}>
                      <span className="shipment-marker" aria-hidden="true" />
                      <span>Round {shipment.arrivalRound}</span>
                      <strong>{shipment.quantity} units</strong>
                    </li>
                  ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="order-panel" aria-labelledby="mp-order-heading">
          {isComplete ? (
            <div className="completion-state">
              <p className="eyebrow">Room complete</p>
              <h2 id="mp-order-heading">Final Results Unlocked</h2>
              <p>Your role total cost</p>
              <strong>{currency.format(view.totals.totalCost)}</strong>
              {bullwhipReport && (
                <p className="mp-total-sc-cost">
                  Combined 4-role cost: <strong>{currency.format(bullwhipReport.totalSupplyChainCost)}</strong>
                </p>
              )}
            </div>
          ) : hasLockedOrder ? (
            <div className="mp-locked-panel" role="status" aria-live="polite">
              <p className="eyebrow">Order locked · Round {view.game.currentRound}</p>
              <h2 id="mp-order-heading">
                {lockedOrderDisplay !== null ? `${lockedOrderDisplay} units` : "Order submitted"}
              </h2>
              <p>
                Your decision is committed atomically in the database. The round advances automatically once all 4 roles lock in.
              </p>
              {waitingOnRoles.length > 0 && (
                <p className="mp-waiting-list">
                  Waiting on:{" "}
                  <strong>{waitingOnRoles.map((role) => ROLE_LABELS[role]).join(", ")}</strong>
                </p>
              )}
            </div>
          ) : (
            <>
              <div className="section-heading order-heading">
                <div>
                  <p className="eyebrow">{ROLE_LABELS[viewerRole]} decision</p>
                  <h2 id="mp-order-heading">Place your order</h2>
                </div>
                <span className="previous-order">R{view.game.currentRound}</span>
              </div>
              <form onSubmit={handleSubmitMove} noValidate>
                <label htmlFor="mp-order-quantity">Order quantity</label>
                <div className="input-row">
                  <input
                    id="mp-order-quantity"
                    name="orderQuantity"
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    value={orderInput}
                    onChange={(event) => {
                      setOrderInput(event.target.value);
                      setSubmitError("");
                    }}
                    aria-invalid={submitError !== ""}
                    aria-describedby={submitError ? "mp-order-error" : undefined}
                    disabled={submitting}
                  />
                  <span>units</span>
                </div>
                {submitError && (
                  <p className="inline-error" id="mp-order-error" role="alert">
                    {submitError}
                  </p>
                )}
                <button type="submit" disabled={submitting}>
                  {submitting ? "Locking in..." : "Lock in order"} <span aria-hidden="true">→</span>
                </button>
              </form>
              <p className="mp-privacy-note">
                Other roles see that you locked in, never your order amount while the round is live.
              </p>
            </>
          )}
        </aside>
      </section>

      <section className="mp-section" aria-labelledby="mp-history-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Personal ledger</p>
            <h3 id="mp-history-heading">{ROLE_LABELS[viewerRole]} round history</h3>
          </div>
        </div>
        {view.history.length === 0 ? (
          <p className="empty-pipeline">No completed rounds yet.</p>
        ) : (
          <div className="mp-table-wrap">
            <table className="mp-table">
              <thead>
                <tr>
                  <th>Round</th>
                  <th>Demand</th>
                  <th>Received</th>
                  <th>Ordered</th>
                  <th>Ending Inv</th>
                  <th>Backorder</th>
                  <th>Round Cost</th>
                </tr>
              </thead>
              <tbody>
                {view.history.map((row) => (
                  <tr key={row.roundNumber}>
                    <td>{row.roundNumber}</td>
                    <td>{row.immediateDownstreamOrder}</td>
                    <td>{row.incomingShipment}</td>
                    <td>{row.orderPlaced}</td>
                    <td>{row.endingInventory}</td>
                    <td>{row.endingBackorders}</td>
                    <td>{currency.format(row.totalCost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {isComplete && bullwhipReport && (
        <section className="mp-section mp-bullwhip-section" aria-labelledby="mp-bullwhip-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Post-game reveal · all 4 roles</p>
              <h2 id="mp-bullwhip-heading">Supply-Chain Bullwhip Results</h2>
            </div>
            <span className="role-label">
              Total: {currency.format(bullwhipReport.totalSupplyChainCost)}
            </span>
          </div>

          <div className="mp-table-wrap">
            <table className="mp-table">
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Controller</th>
                  <th>Total Cost</th>
                  <th>Holding</th>
                  <th>Backorder</th>
                  <th>Max Backorder</th>
                  <th>Stockout Rds</th>
                  <th>Bullwhip Ratio</th>
                  <th>Cohort p50 Cost</th>
                </tr>
              </thead>
              <tbody>
                {bullwhipReport.roles.map((row) => {
                  const cohort = findMatchingCohort(benchmarks, {
                    gameMode: view.game.mode,
                    visibilityMode: view.game.visibilityMode,
                    controllerType: row.controllerType,
                    role: row.role,
                  });
                  return (
                    <tr key={row.role}>
                      <td><strong>{ROLE_LABELS[row.role]}</strong></td>
                      <td>{row.controllerType === "ai" ? "AI" : row.displayLabel ?? "Human"}</td>
                      <td>{currency.format(row.totalCost)}</td>
                      <td>{currency.format(row.totalHoldingCost)}</td>
                      <td>{currency.format(row.totalBackorderCost)}</td>
                      <td>{row.maxBackorderDepth}</td>
                      <td>{row.stockoutRounds}</td>
                      <td>{formatRatio(row.bullwhipRatio)}</td>
                      <td>{cohort ? formatMoney(cohort.cost_p50) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="mp-matrix-block">
            <h3>Orders by round (Retailer → Factory)</h3>
            <div className="mp-table-wrap">
              <table className="mp-table">
                <thead>
                  <tr>
                    <th>Round</th>
                    <th>Customer Demand</th>
                    {CANONICAL_ROLES.map((role) => (
                      <th key={role}>{ROLE_LABELS[role]}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {bullwhipReport.roundMatrix.map((row) => (
                    <tr key={row.roundNumber}>
                      <td>{row.roundNumber}</td>
                      <td>{row.customerDemand}</td>
                      {CANONICAL_ROLES.map((role) => (
                        <td key={role}>{row.ordersByRole[role] ?? "—"}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="mp-benchmarks-block" aria-live="polite">
            <p className="eyebrow">Historical PySpark cohort benchmarks</p>
            {benchmarksLoading ? (
              <p className="empty-pipeline">Loading cohort benchmarks…</p>
            ) : benchmarks && benchmarks.available ? (
              <dl className="mp-benchmarks-grid">
                <div>
                  <dt>Historical games</dt>
                  <dd>{benchmarks.summary.totalGames}</dd>
                </div>
                <div>
                  <dt>Cost p25 / p50 / p75</dt>
                  <dd>
                    {formatMoney(benchmarks.summary.overallCostPercentiles.p25)} /{" "}
                    {formatMoney(benchmarks.summary.overallCostPercentiles.p50)} /{" "}
                    {formatMoney(benchmarks.summary.overallCostPercentiles.p75)}
                  </dd>
                </div>
                <div>
                  <dt>Bullwhip p25 / p50 / p75</dt>
                  <dd>
                    {formatRatio(benchmarks.summary.overallBullwhipPercentiles.p25)} /{" "}
                    {formatRatio(benchmarks.summary.overallBullwhipPercentiles.p50)} /{" "}
                    {formatRatio(benchmarks.summary.overallBullwhipPercentiles.p75)}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="mp-privacy-note">
                {benchmarks?.reason ?? "No cohort benchmarks snapshot available yet. Run npm run analytics:run after completing games to generate PySpark percentiles."}
              </p>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
