"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { User } from "firebase/auth";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { Switch } from "@astryxdesign/core/Switch";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { GOAL_PRICE, GOAL_TARGET, ROOMS, TIERS, type Delivery, type Gift, type Giver } from "@/data/gifts";
import {
  AdminError, boughtByUs, deleteGift, fetchAll, fetchGoalPeople, logOut, markBought, publish, releaseHold, saveDelivery, saveGoal, setHidden, setLocked, setTier, signIn, undoPurchases,
  watchUser, type AdminData, type GoalPeople,
} from "@/lib/admin";
import { formatBRL, holdEndsAt, unitsLeft } from "@/lib/catalog";
import { ADMIN_UIDS, fetchDelivery, fetchGoal, type Reservation } from "@/lib/firebase";
import { Dashboard } from "./Dashboard";
import { GiftForm, parsePrice } from "./GiftForm";
import { hide, useIsNarrow } from "@/lib/hooks";
import styles from "./Admin.module.css";

export function Admin() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => watchUser(setUser), []);

  if (user === undefined) return <main className={styles.page}>Carregando…</main>;
  if (!user)
    return (
      <main className={styles.page}>
        <h1 className={styles.title}>Painel</h1>
        <div>
          <Button label="Entrar com Google" variant="primary" size="lg" onClick={() => signIn().catch(() => {})} />
        </div>
      </main>
    );
  if (!ADMIN_UIDS.includes(user.uid))
    return (
      <main className={styles.page}>
        <h1 className={styles.title}>Esta conta não tem acesso</h1>
        <p>
          Se você é um dos noivos, envie este código para liberar o acesso: <code className={styles.uid}>{user.uid}</code>
        </p>
        <div>
          <Button label="Sair" variant="secondary" onClick={() => logOut()} />
        </div>
      </main>
    );
  return <Panel user={user} />;
}

function Panel({ user }: { user: User }) {
  const [tab, setTab] = useState("visao");
  return (
    <main className={styles.page}>
      <header className={styles.head}>
        <h1 className={styles.title}>Painel</h1>
        <span className={styles.who}>
          <Link href="/" className={styles.link}>ver o site</Link> · {user.email} · <button type="button" className={styles.link} onClick={() => logOut()}>sair</button>
        </span>
      </header>
      <TabList value={tab} onChange={setTab}>
        <Tab value="visao" label="Visão geral" />
        <Tab value="presentes" label="Presentes" />
        <Tab value="entrega" label="Entrega" />
        <Tab value="meta" label="Meta" />
      </TabList>
      {tab === "visao" ? <Dashboard /> : tab === "presentes" ? <Gifts /> : tab === "meta" ? <GoalForm user={user} /> : <DeliveryForm />}
    </main>
  );
}

/** Accent- and case-insensitive, so "geladeira" finds "Geladeira" and "cafe" finds "Café". */
const fold = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const when = (ms: number) => new Date(ms).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });

/** "expira em 20 h" / "expira em 2 dias" / "expirada". */
function expiry(reservedAt: number, now: number) {
  const h = Math.floor((holdEndsAt(reservedAt) - now) / 3600_000);
  return h < 0 ? "expirada" : h < 24 ? `expira em ${Math.max(h, 1)} h` : `expira em ${Math.floor(h / 24)} ${h < 48 ? "dia" : "dias"}`;
}

/**
 * Grouped by what needs doing: reservations waiting for a purchase, drafts to publish, what's still open, what's done.
 * Clicking a gift opens its panel (beside the list, or in a dialog on a phone) with every control it has.
 */
function Gifts() {
  const [data, setData] = useState<AdminData | null>(null);
  // true = the list didn't load; a string = what went wrong with the last action.
  const [failed, setFailed] = useState<boolean | string>(false);
  const [room, setRoom] = useState("todos");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Gift | "new" | null>(null);
  const [deleting, setDeleting] = useState<Gift | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const narrow = useIsNarrow();

  const load = useCallback(
    () =>
      fetchAll()
        .then((d) => {
          setData(d);
          setNow(Date.now());
        })
        .catch(() => setFailed(true)),
    [],
  );
  useEffect(() => {
    load();
  }, [load]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setFailed(false);
    try {
      await fn();
    } catch (err) {
      setFailed(err instanceof AdminError ? err.message : "Uma ação falhou. A lista foi recarregada; tente de novo.");
    } finally {
      await load();
      setBusy(null);
    }
  };

  if (!data) return <p>{failed === true ? "Não deu para carregar. Recarregue a página." : "Carregando presentes…"}</p>;

  const q = fold(query.trim());
  const shown = data.gifts.filter((g) => (room === "todos" || g.room === room) && (!q || fold(g.name).includes(q)));
  // Soonest to expire first.
  const waiting = shown
    .flatMap((g) => (data.active[g.id] ?? []).map((r) => ({ g, r })))
    .sort((a, b) => a.r.reservedAt - b.r.reservedAt);
  const drafts = shown.filter((g) => g.status === "draft");
  // Everything published and not bought, unless active reservations hold all its free units (then it's in "waiting").
  // A catch-all on purpose: a stale hold or an old status must never make a gift vanish from the panel.
  const open = shown.filter((g) => g.status !== "draft" && g.status !== "bought" && (unitsLeft(g) > 0 || !data.active[g.id]?.length));
  const done = shown.filter((g) => g.status === "bought");
  const gift = data.gifts.find((g) => g.id === selected) ?? null;

  const item = (g: Gift, extra?: React.ReactNode, action?: React.ReactNode) => (
    <li key={g.id} className={styles.item} aria-busy={busy === g.id} data-selected={g.id === selected || undefined}>
      <button type="button" className={styles.itemMain} onClick={() => setSelected(g.id)}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {g.photos[0] ? <img src={g.photos[0]} alt="" referrerPolicy="no-referrer" className={styles.thumb} onError={hide} /> : <span className={styles.thumb} />}
        <span className={styles.itemText}>
          <strong>{g.name}</strong>
          <span className={styles.meta}>
            <span className={styles.roomTag}>{ROOMS.find((r) => r.id === g.room)?.name}</span>
            {extra ?? <GiftFacts gift={g} />}
          </span>
        </span>
        <span className={styles.price}>
          {formatBRL(g.price)}
          {g.quantity > 1 && " cada"}
        </span>
      </button>
      {action && <span className={styles.itemActions}>{action}</span>}
    </li>
  );

  const panel = gift && (
    <GiftPanel
      key={gift.id}
      gift={gift}
      reservations={data.active[gift.id] ?? []}
      now={now}
      busy={busy === gift.id}
      onAction={(fn) => run(gift.id, fn)}
      onEdit={() => setEditing(gift)}
      onDelete={() => setDeleting(gift)}
    />
  );

  return (
    <section className={styles.section}>
      <div className={styles.toolbar}>
        <div className={styles.filters}>
          <span className={styles.roomFilter}>
            <Selector
              label="Cômodo"
              isLabelHidden
              size="sm"
              options={[{ value: "todos", label: "Todos os cômodos" }, ...ROOMS.map((r) => ({ value: r.id, label: r.name }))]}
              value={room}
              onChange={setRoom}
            />
          </span>
          <TextInput label="Buscar presente" isLabelHidden placeholder="Buscar presente…" size="sm" value={query} onChange={setQuery} />
        </div>
        <Button label="Adicionar presente" variant="primary" onClick={() => setEditing("new")} />
      </div>
      {typeof failed === "string" && <p className={styles.error} role="alert">{failed}</p>}

      <div className={styles.split}>
        <div className={styles.lanes}>
          {waiting.length > 0 && (
            <div className={styles.lane} data-urgent>
              <h2 className={styles.laneName}>
                Esperando confirmação <span>{waiting.length === 1 ? "1 reserva" : `${waiting.length} reservas`}</span>
              </h2>
              <ul className={styles.items}>
                {waiting.map(({ g, r }) => (
                  <ReservationItem key={r.token} gift={g} res={r} now={now} busy={busy === g.id} item={item} onAction={(fn) => run(g.id, fn)} />
                ))}
              </ul>
            </div>
          )}
          {drafts.length > 0 && (
            <div className={styles.lane}>
              <h2 className={styles.laneName}>
                Rascunhos <span>{drafts.length === 1 ? "1 pra publicar" : `${drafts.length} pra publicar`}</span>
              </h2>
              <ul className={styles.items}>
                {drafts.map((g) =>
                  item(g, undefined, <Button label="Publicar" variant="primary" size="sm" isDisabled={busy === g.id} onClick={() => run(g.id, () => publish(g.id))} />),
                )}
              </ul>
            </div>
          )}
          {open.length > 0 && (
            <div className={styles.lane}>
              <h2 className={styles.laneName}>
                Disponíveis <span>{open.length}</span>
              </h2>
              <ul className={styles.items}>
                {open.map((g) =>
                  item(
                    g,
                    undefined,
                    unitsLeft(g) > 0 && (
                      <Button
                        label={unitsLeft(g) > 1 ? "Compramos 1" : "Comprado por nós"}
                        variant="secondary"
                        size="sm"
                        isDisabled={busy === g.id}
                        onClick={() => run(g.id, () => boughtByUs(g, 1))}
                      />
                    ),
                  ),
                )}
              </ul>
            </div>
          )}
          {done.length > 0 && (
            <div className={styles.lane}>
              <Collapsible
                trigger={
                  <span className={styles.laneName}>
                    Comprados <span>{done.length} · mostrar</span>
                  </span>
                }
                defaultIsOpen={false}
              >
                <ul className={styles.items}>{done.map((g) => item(g))}</ul>
              </Collapsible>
            </div>
          )}
          {shown.length === 0 && <p className={styles.muted}>Nenhum presente aqui.</p>}
        </div>

        {narrow ? (
          <Dialog isOpen={gift !== null} onOpenChange={(o) => !o && setSelected(null)} width="100%" maxHeight="92dvh" variant="fullscreen">
            {gift && <DialogHeader title="Presente" onOpenChange={(o) => !o && setSelected(null)} />}
            <div className={styles.dialogScroll}>{panel}</div>
          </Dialog>
        ) : (
          <aside className={styles.panel} aria-label="Presente selecionado">
            {panel ?? <p className={styles.muted}>Clique num presente pra ver e mudar tudo dele aqui.</p>}
          </aside>
        )}
      </div>

      <GiftForm target={editing} onClose={() => setEditing(null)} onSaved={load} />
      <AlertDialog
        isOpen={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Excluir “${deleting?.name ?? ""}”?`}
        description="O presente some da lista. Não dá para desfazer."
        cancelLabel="Cancelar"
        actionLabel="Excluir"
        actionVariant="destructive"
        onAction={async () => {
          const g = deleting!;
          setDeleting(null);
          setSelected(null);
          await run(g.id, () => deleteGift(g.id));
        }}
      />
    </section>
  );
}

/** One unit per cell: given (solid), held (terracotta), open (empty). Only drawn for small quantities. */
function UnitCells({ gift: g }: { gift: Gift }) {
  if (g.quantity < 2 || g.quantity > 12) return null;
  return (
    <span className={styles.cells} aria-hidden>
      {Array.from({ length: g.quantity }, (_, i) => (
        <i key={i} data-k={i < g.boughtUnits ? "b" : i < g.boughtUnits + g.heldUnits ? "h" : undefined} />
      ))}
    </span>
  );
}

const giverText = (x: Giver) => (x.byCouple ? x.name || "noivos" : `${x.name} · ${x.tier}`);

/** The short line under a gift's name: units, who gave it, and whether it's hidden or locked on the site. */
function GiftFacts({ gift: g }: { gift: Gift }) {
  const facts = [
    g.quantity > 1 && `${g.boughtUnits} de ${g.quantity}${g.heldUnits ? ` · ${g.heldUnits} reservada${g.heldUnits > 1 ? "s" : ""}` : ""}`,
    g.givers.length > 0 && g.givers.map(giverText).join(", "),
    g.locked && "🔒 até a casa",
    g.hidden && "oculto no site",
  ].filter(Boolean);
  return (
    <>
      <UnitCells gift={g} />
      {facts.length > 0 && <span>{facts.join(" · ")}</span>}
    </>
  );
}

function ReservationItem({
  gift: g, res: r, now, busy, item, onAction,
}: {
  gift: Gift;
  res: Reservation;
  now: number;
  busy: boolean;
  item: (g: Gift, extra?: React.ReactNode, action?: React.ReactNode) => React.ReactNode;
  onAction: (fn: () => Promise<unknown>) => void;
}) {
  const facts = (
    <>
      <span>
        {r.name} · {g.holds[r.holdId]?.giverTier ?? r.tier}
        {g.quantity > 1 && ` · ${r.units} de ${g.quantity} un.`}
      </span>
      <span className={styles.clock}>{expiry(r.reservedAt, now)}</span>
    </>
  );
  return item(
    g,
    facts,
    <>
      <Button label="Já comprou" variant="primary" size="sm" isDisabled={busy} onClick={() => onAction(() => markBought(g, r))} />
      <Button label="Liberar" variant="secondary" size="sm" isDisabled={busy} onClick={() => onAction(() => releaseHold(g, r))} />
    </>,
  );
}

/** Everything about one gift, with room for each control to have its label. */
function GiftPanel({
  gift: g, reservations, now, busy, onAction, onEdit, onDelete,
}: {
  gift: Gift;
  reservations: Reservation[];
  now: number;
  busy: boolean;
  onAction: (fn: () => Promise<unknown>) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const left = unitsLeft(g);
  const [ourUnits, setOurUnits] = useState(1);
  const pick = Math.min(ourUnits, left);
  const draft = g.status === "draft";

  return (
    <div className={styles.detail} aria-busy={busy}>
      <div className={styles.detailTop}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {g.photos[0] ? <img src={g.photos[0]} alt="" referrerPolicy="no-referrer" className={styles.detailThumb} onError={hide} /> : <span className={styles.detailThumb} />}
        <div>
          <h3 className={styles.detailName}>{g.name}</h3>
          <span className={styles.muted}>
            {ROOMS.find((r) => r.id === g.room)?.name} · {formatBRL(g.price)}
            {g.quantity > 1 && " cada"}
          </span>
        </div>
      </div>

      {reservations.length > 0 && (
        <div className={styles.block}>
          <h4>Reservas</h4>
          {reservations.map((r) => (
            <div key={r.token} className={styles.res}>
              <span>
                <strong>{r.name}</strong> · {r.email}
                {g.quantity > 1 && ` · ${r.units} un.`}
              </span>
              <span className={styles.muted}>
                {when(r.reservedAt)} · <span className={styles.clock}>{expiry(r.reservedAt, now)}</span>
              </span>
              <span className={styles.resActions}>
                <Button label="Já comprou" variant="primary" size="sm" isDisabled={busy} onClick={() => onAction(() => markBought(g, r))} />
                <Button label="Liberar" variant="secondary" size="sm" isDisabled={busy} onClick={() => onAction(() => releaseHold(g, r))} />
                <span className={styles.tier}>
                  <Selector
                    label={`Corrigir parentesco de ${r.name}`}
                    isLabelHidden
                    size="sm"
                    options={TIERS.map((t) => ({ value: t, label: t }))}
                    value={g.holds[r.holdId]?.giverTier ?? r.tier}
                    onChange={(t) => onAction(() => setTier(g, r, t))}
                  />
                </span>
              </span>
            </div>
          ))}
        </div>
      )}

      <div className={styles.block}>
        <h4>{g.quantity > 1 ? "Unidades" : "Compra"}</h4>
        <span className={styles.meta}>
          <UnitCells gift={g} />
          <span>
            {g.quantity > 1
              ? `${g.boughtUnits} de ${g.quantity} compradas${g.heldUnits ? ` · ${g.heldUnits} reservada${g.heldUnits > 1 ? "s" : ""}` : ""}`
              : g.boughtUnits ? "Comprado" : g.heldUnits ? "Reservado" : "Ainda não comprado"}
          </span>
        </span>
        {g.givers.length > 0 && <span className={styles.muted}>Deram: {g.givers.map((x) => giverText(x) + (g.quantity > 1 ? ` ×${x.units}` : "")).join(", ")}</span>}
        <span className={styles.resActions}>
          {!draft && left > 1 && (
            <span className={styles.tier}>
              <Selector
                label={`Quantas unidades de ${g.name} nós compramos`}
                isLabelHidden
                size="sm"
                options={Array.from({ length: left }, (_, i) => ({ value: String(i + 1), label: `${i + 1} de ${left}` }))}
                value={String(pick)}
                onChange={(v) => setOurUnits(Number(v))}
              />
            </span>
          )}
          {!draft && left > 0 && (
            <Button
              label={left > 1 ? `Compramos ${pick === 1 ? "1 unidade" : `${pick} unidades`}` : "Comprado por nós"}
              variant="secondary"
              size="sm"
              isDisabled={busy}
              onClick={() => onAction(() => boughtByUs(g, pick))}
            />
          )}
          {g.boughtUnits > 0 && (
            <Button label="Desfazer compras" variant="ghost" size="sm" isDisabled={busy} onClick={() => onAction(() => undoPurchases(g))} />
          )}
        </span>
      </div>

      <div className={styles.block}>
        <h4>No site</h4>
        {draft ? (
          <span className={styles.resActions}>
            <span className={styles.muted}>Rascunho: ainda não aparece pros convidados.</span>
            <Button label="Publicar" variant="primary" size="sm" isDisabled={busy} onClick={() => onAction(() => publish(g.id))} />
          </span>
        ) : (
          <>
            <Switch label="Visível no site" size="sm" value={!g.hidden} isDisabled={busy} onChange={(on) => onAction(() => setHidden(g.id, !on))} />
            <Switch label="Bloquear até a casa" size="sm" value={g.locked === true} isDisabled={busy} onChange={(on) => onAction(() => setLocked(g.id, on))} />
          </>
        )}
      </div>

      {g.links.length > 0 && (
        <div className={styles.block}>
          <h4>Lojas</h4>
          <ul className={styles.links}>
            {g.links.map((l, i) => (
              <li key={l.url + i}>
                <a href={l.url} target="_blank" rel="noopener noreferrer">{l.store || l.url}</a>
                {l.coupon && <span className={styles.muted}> · cupom {l.coupon}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={styles.detailFoot}>
        <Button label="Editar presente" variant="secondary" size="sm" isDisabled={busy} onClick={onEdit} />
        <Button label="Excluir" variant="ghost" size="sm" isDisabled={busy} onClick={onDelete} />
      </div>
    </div>
  );
}

function DeliveryForm() {
  const [form, setForm] = useState<Delivery | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  useEffect(() => {
    fetchDelivery()
      .then((d) => setForm(d ?? { recipient: "", address: "" }))
      .catch(() => setState("error"));
  }, []);
  if (!form) return <p>{state === "error" ? "Não deu para carregar." : "Carregando…"}</p>;

  return (
    <form
      className={styles.form}
      onSubmit={async (e) => {
        e.preventDefault();
        setState("saving");
        try {
          await saveDelivery({ recipient: form.recipient.trim(), address: form.address.trim() });
          setState("saved");
        } catch {
          setState("error");
        }
      }}
    >
      <p className={styles.muted}>Aparece no bloco “Como enviar o presente” do site e nos e-mails, com botão de copiar.</p>
      <TextInput label="Nome do destinatário" value={form.recipient} onChange={(v) => setForm({ ...form, recipient: v })} isRequired />
      <TextArea label="Endereço completo" description="Rua, número, complemento, bairro, cidade, UF e CEP." value={form.address} rows={4} onChange={(v) => setForm({ ...form, address: v })} isRequired />
      <div className={styles.actions}>
        <Button label="Salvar" variant="primary" type="submit" isLoading={state === "saving"} />
        {state === "saved" && <span className={styles.muted}>Salvo.</span>}
        {state === "error" && <span className={styles.error}>Não deu para salvar.</span>}
      </div>
    </form>
  );
}

function GoalForm({ user }: { user: User }) {
  const [people, setPeople] = useState<GoalPeople | null>(null);
  const [form, setForm] = useState({ target: "", mine: "", price: "" });
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error" | "invalid">("idle");
  const load = useCallback(
    () =>
      Promise.all([fetchGoal(), fetchGoalPeople()])
        .then(([g, p]) => {
          setPeople(p);
          setState("idle");
          setForm({ target: String(g?.target ?? GOAL_TARGET), mine: p[user.uid] ? String(p[user.uid].amount) : "", price: String(g ? (g.price ?? "") : GOAL_PRICE) });
          return true;
        })
        .catch(() => (setState("error"), false)),
    [user.uid],
  );
  useEffect(() => void load(), [load]);
  if (!people) return <p>{state === "error" ? "Não deu para carregar." : "Carregando…"}</p>;

  const name = user.displayName?.split(" ")[0] || user.email || "Eu";
  const total = Object.values(people).reduce((s, p) => s + p.amount, 0);
  return (
    <form
      className={styles.form}
      onSubmit={async (e) => {
        e.preventDefault();
        const target = parsePrice(form.target.trim());
        const mine = form.mine.trim() ? parsePrice(form.mine.trim()) : 0;
        const price = form.price.trim() ? parsePrice(form.price.trim()) : 0;
        if ([target, mine, price].some((v) => !Number.isFinite(v) || v < 0)) return setState("invalid");
        setState("saving");
        try {
          await saveGoal({ uid: user.uid, name }, mine, target, price);
          if (await load()) setState("saved");
        } catch {
          setState("error");
        }
      }}
    >
      <p className={styles.muted}>
        No site aparece só o total juntado e quanto falta pra entrada; quanto cada um tem fica só aqui. Meta 0 esconde a barra.
      </p>
      <ul className={styles.muted}>
        {Object.entries(people).map(([uid, p]) => (
          <li key={uid}>
            {p.name}: {formatBRL(p.amount)}
          </li>
        ))}
        <li>
          <strong>Total: {formatBRL(total)}</strong>
        </li>
      </ul>
      <TextInput label="Valor da entrada (R$)" value={form.target} onChange={(v) => setForm({ ...form, target: v })} isRequired />
      <TextInput label="Valor do imóvel (R$)" description="Opcional, só pra referência. No site aparece como “Imóvel de até R$ …”." value={form.price} onChange={(v) => setForm({ ...form, price: v })} />
      <TextInput label={`Quanto eu (${name}) já tenho (R$)`} value={form.mine} onChange={(v) => setForm({ ...form, mine: v })} />
      <div className={styles.actions}>
        <Button label="Salvar" variant="primary" type="submit" isLoading={state === "saving"} />
        {state === "saved" && <span className={styles.muted}>Salvo.</span>}
        {state === "error" && <span className={styles.error}>Não deu para salvar.</span>}
        {state === "invalid" && <span className={styles.error}>Use valores válidos, tipo 80.000 ou 80000,00.</span>}
      </div>
    </form>
  );
}
