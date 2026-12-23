import { useEffect, useMemo, useRef, useState } from "react";
import { useBlocker, useNavigate, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Notice, FolderPicker, Icon } from "@panasms/ui";
import { managed } from "@panasms/operations";
import { request } from "@panasms/client";
import { translator } from "@panasms/i18n";
import { mdiArrowLeft, mdiFolderOpenOutline, mdiPlay, mdiCheck } from "@mdi/js";
import { Modal } from "./container-dialog";
import {
  Connections,
  ReusePicker,
  validSelection,
  sameBindings,
  type Binding,
  type Discovery,
} from "./compose-reuse";
import { Builder, HostPath } from "./compose-builder";
import { ComposeCode } from "./compose-code";
import { parseCompose } from "./compose-model";
const tr = translator("containers");
type Draft = {
  reuse?: Binding[] | null;
  previous?: boolean;
  pending?: boolean;
  source: string;
  env: string;
  directory: string;
  revision: string;
};
type BackupScope = { projectId?: string; containerIds?: string[] };
type ApplicationPlan = {
  name: string;
  sources: {
    kind: string;
    path: string;
    application?: { service?: { projectId: string } };
  }[];
};

export function BackupImpact({ plan }: { plan: BackupScope }) {
  const relevant = !!plan.projectId || !!plan.containerIds?.length;
  const plans = useQuery({
    queryKey: [
      "containers",
      "backup-impact",
      plan.projectId,
      plan.containerIds,
    ],
    enabled: relevant,
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const result = await request<{ plans: ApplicationPlan[] }>(
        "module-api/backup/state",
        "GET",
      );
      return (result.plans ?? [])
        .filter((p) =>
          p.sources.some(
            (s) =>
              s.kind === "container" &&
              (plan.containerIds?.includes(s.path) ||
                (plan.projectId &&
                  s.application?.service?.projectId === plan.projectId)),
          ),
        )
        .map((p) => p.name);
    },
  });
  if (!relevant) return null;
  if (plans.isError) return <Notice>{tr("plansUnknown")}</Notice>;
  if (plans.isPending) return <p role="status">{tr("loading")}</p>;
  return plans.data.length ? (
    <Notice>{tr("plansAffected", { names: plans.data.join(", ") })}</Notice>
  ) : null;
}

type Plan = BackupScope & {
  reuse?: Binding[];
  updated?: string[];
  rollback: boolean;
  images: { reference: string; status: string; id?: string }[];
  token: string;
  services: {
    name: string;
    image: string;
    ports: string[] | null;
    mounts: string[] | null;
    change: string;
  }[];
};
const initial: Draft = {
  source: "services:\n  web:\n    image: nginx:alpine\n",
  env: "",
  directory: "",
  revision: "",
};
const api = <T,>(path: string, body?: unknown) =>
  request<T>("module-api/containers/" + path, body ? "POST" : "GET", body);
export function ComposeEditor({
  name,
  images,
  ready,
}: {
  name?: string;
  images: string[];
  ready: boolean;
}) {
  const q = useQuery({
    queryKey: ["containers", "editor", name],
    queryFn: () => api<Draft>("project?id=" + encodeURIComponent(name!)),
    enabled: !!name,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (name && (q.isPending || (q.isFetching && !q.data)))
    return <p role="status">{tr("loading")}</p>;
  if (name && q.error) return <Notice error>{q.error.message}</Notice>;
  return (
    <Editor
      images={images}
      name={name}
      original={name ? q.data! : initial}
      ready={ready}
    />
  );
}
type FileEntry = {
  name: string;
  path: string;
  size: number;
  directory: boolean;
  link: boolean;
};
async function readFile(e: FileEntry, limit: number) {
  if (e.size > limit) throw Error(tr("composeTooLarge"));
  const r = await fetch(
    "/api/v1/files/content?" +
      new URLSearchParams({ target: "viewer:" + e.path }),
  );
  if (!r.ok) throw Error(tr("composeReadError"));
  const text = await r.text();
  if (new TextEncoder().encode(text).length > limit)
    throw Error(tr("composeTooLarge"));
  return text;
}
function ImportFile({
  accept,
  close,
}: {
  accept: (s: string, env: string, dir: string) => void;
  close: () => void;
}) {
  const [folder, setFolder] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const q = useQuery({
    queryKey: ["containers", "compose-input", folder],
    queryFn: () =>
      managed<{ entries: FileEntry[] }>("files", undefined, folder),
    enabled: !!folder,
  });
  const files = q.data?.entries.filter((e) => !e.directory && !e.link) ?? [];
  async function choose(e: FileEntry) {
    setBusy(true);
    try {
      const env = files.find((f) => f.name === ".env");
      accept(
        await readFile(e, 256 << 10),
        env ? await readFile(env, 64 << 10) : "",
        folder,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="containers-form">
      <div className="compose-line">
        <strong>{tr("composeImport")}</strong>
        <Button disabled={busy} onClick={close}>
          {tr("cancel")}
        </Button>
      </div>
      {error && <Notice error>{error}</Notice>}
      {!folder ? (
        <FolderPicker policy="share" onChoose={setFolder} />
      ) : (
        <>
          <Button disabled={busy} onClick={() => setFolder("")}>
            {folder}
          </Button>
          {q.isPending ? (
            <p>{tr("loading")}</p>
          ) : q.error ? (
            <Notice error>{q.error.message}</Notice>
          ) : (
            <>
              {files
                .filter((e) => /\.ya?ml$/i.test(e.name))
                .map((e) => (
                  <Button
                    disabled={busy}
                    key={e.path}
                    onClick={() => void choose(e)}
                  >
                    {e.name}
                  </Button>
                ))}
              {!files.some((e) => /\.ya?ml$/i.test(e.name)) && (
                <p>{tr("composeNoFiles")}</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
function Editor({
  name,
  images,
  original,
  ready,
}: {
  name?: string;
  images: string[];
  original: Draft;
  ready: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate(),
    cache = useQueryClient();
  const [refreshImages, setRefresh] = useState(false);
  const [baseline, setBaseline] = useState(original);
  const [draft, setDraft] = useState(original),
    [target, setTarget] = useState(name ?? ""),
    [mode, setMode] = useState(name ? "yaml" : "form"),
    [importing, setImport] = useState(false);
  const [discovery, setDiscovery] = useState<Discovery>();
  const [choosing, setChoosing] = useState(false);
  const selection = draft.reuse ?? [];
  const beforeChoice = useRef<Binding[]>([]);
  const review = useRef<HTMLDivElement>(null);
  const [plan, setPlan] = useState<Plan>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [job, setJob] = useState(
      () => (name && new URLSearchParams(location.search).get("job")) || "",
    );
  useEffect(() => {
    if (choosing || plan) review.current?.focus();
  }, [choosing, plan]);
  useEffect(() => {
    if (error) review.current?.focus();
  }, [error]);
  const op = useRef(""),
    allow = useRef(false);
  const parsed = useMemo(() => {
    try {
      return { doc: parseCompose(draft.source) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [draft.source]);
  const dirty =
    target !== (name ?? "") ||
    draft.source !== baseline.source ||
    draft.env !== baseline.env ||
    draft.directory !== baseline.directory ||
    !sameBindings(selection, baseline.reuse ?? []);
  const blocker = useBlocker(() => dirty && !allow.current);
  useEffect(() => {
    if (!dirty) return;
    const leave = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [dirty]);
  function reset() {
    setDiscovery(undefined);
    setChoosing(false);
    setPlan(undefined);
    setError("");
    op.current = "";
  }
  function edit(v: Partial<Draft>) {
    reset();
    setDraft((d) => ({ ...d, ...v }));
  }
  const body = {
    action: "project.apply",
    target,
    compose: draft.source,
    reuse: selection,
    env: draft.env,
    directory: draft.directory,
    revision: draft.revision,
  };
  async function check(rollback = false) {
    setBusy(true);
    setError("");
    op.current = "";
    try {
      const result = await api<Plan | Discovery>("project/check", {
        ...body,
        discover: !rollback && !choosing && (!name || !!selection.length),
        rollback,
        refreshImages: !rollback && refreshImages,
      });
      if ("clients" in result) {
        beforeChoice.current = selection;
        setDiscovery(result);
        setChoosing(true);
      } else {
        setPlan(result);
        setChoosing(false);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const missing =
    plan?.images.filter((i) => i.status === "missing" || i.status === "refresh")
      .length ?? 0;
  const unavailable = plan?.images.some(
    (i) => !["missing", "refresh", "compatible"].includes(i.status),
  );
  async function apply() {
    if (!plan || busy || job) return;
    setBusy(true);
    setError("");
    if (!op.current)
      op.current = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
        v.toString(16).padStart(2, "0"),
      ).join("");
    try {
      const accepted = await api<{ id: string }>("action", {
        ...body,
        action: "project.apply",
        plan: plan.token,
        rollback: plan.rollback,
        refreshImages: !plan.rollback && refreshImages,
        id: op.current,
      });
      setJob(accepted.id || op.current);
      void cache.invalidateQueries({ queryKey: ["containers", "jobs"] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const jobs = useQuery({
    queryKey: ["containers", "compose-job", job],
    queryFn: () =>
      api<
        {
          id: string;
          action: string;
          target: string;
          status: string;
          error?: string;
        }[]
      >("jobs"),
    enabled: !!job,
    retry: false,
    networkMode: "always",
    refetchOnReconnect: true,
    refetchInterval: job ? 1500 : false,
  });
  const result = jobs.data?.find((j) => j.id === job && j.target === target);
  // A failed refetch can retain the previous running snapshot.
  const unknown = jobs.isError || jobs.isPaused;
  useEffect(() => {
    if (!job || unknown) return;
    if (!result) {
      if (jobs.data && !jobs.isFetching && jobs.isFetchedAfterMount) {
        setJob("");
        setError(tr("composeJobGone"));
      }
      return;
    }
    if (result.status === "succeeded") {
      allow.current = true;
      void cache.invalidateQueries({ queryKey: ["containers"] });
      navigate("/containers/projects/" + target, { replace: true });
    } else if (["failed", "cancelled", "interrupted"].includes(result.status)) {
      setError(result.error || tr("failed"));
      setJob("");
      setPlan(undefined);
      op.current = "";
      setBusy(true);
      void api<Draft>("project?id=" + encodeURIComponent(target))
        .then((current) => {
          if (
            plan?.rollback ||
            (current.source === draft.source &&
              current.env === draft.env &&
              current.directory === draft.directory &&
              sameBindings(current.reuse ?? [], selection))
          ) {
            setDiscovery(undefined);
            setDraft(current);
            setBaseline(current);
            setRefresh(false);
          }
        })
        .catch(() => {})
        .finally(() => setBusy(false));
    }
  }, [result?.status, job, jobs.data, jobs.isFetching, unknown]);
  return (
    <section className="compose-editor">
      <div className="compose-line">
        <Button
          title={tr("projects")}
          onClick={() =>
            navigate(
              name ? "/containers/projects/" + name : "/containers/projects",
            )
          }
        >
          <Icon path={mdiArrowLeft} />
        </Button>
        <h2>{name || tr("composeNew")}</h2>
      </div>
      {blocker.state === "blocked" && (
        <Modal
          compact
          title={tr("discardTitle")}
          close={() => blocker.reset()}
          footer={
            <>
              <Button data-dialog-cancel onClick={() => blocker.reset()}>
                {tr("cancel")}
              </Button>
              <Button className="danger" onClick={() => blocker.proceed()}>
                {tr("discard")}
              </Button>
            </>
          }
        >
          <p>{tr("discardHint")}</p>
        </Modal>
      )}
      {draft.pending && !plan?.rollback && (
        <Notice error>{tr("pendingLaunch")}</Notice>
      )}
      {!choosing && !plan && !!selection.length && (
        <>
          <Connections bindings={selection} />
          <div>
            <Button
              disabled={busy || !!job}
              onClick={() => edit({ reuse: [] })}
            >
              {tr("reuse.clear")}
            </Button>
          </div>
        </>
      )}
      <fieldset
        disabled={busy || !!job || !!plan?.rollback}
        className="compose-fields"
        hidden={!!plan?.rollback}
      >
        <label>
          {tr("name")}
          <input
            value={target}
            disabled={!!name}
            placeholder="my-project"
            onChange={(e) => {
              reset();
              setTarget(e.target.value);
            }}
          />
        </label>
        <div className="compose-line">
          <div
            className="compose-switch"
            role="group"
            aria-label={tr("composeMode")}
          >
            {["form", "yaml"].map((value) => (
              <Button
                key={value}
                aria-pressed={mode === value}
                onClick={() => {
                  if (value === "form" && !parsed.doc) {
                    setError(tr("composeFixYaml") + " " + parsed.error);
                    return;
                  }
                  setMode(value);
                }}
              >
                {value === "form" ? tr("composeBuilder") : "YAML"}
              </Button>
            ))}
          </div>
          <Button
            title={tr("composeImport")}
            onClick={() => {
              reset();
              setImport(!importing);
            }}
          >
            <Icon path={mdiFolderOpenOutline} />
          </Button>
        </div>
        {importing ? (
          <ImportFile
            close={() => setImport(false)}
            accept={(source, env, directory) => {
              edit({ source, env, directory, reuse: [] });
              if (!target)
                setTarget(
                  directory
                    .split("/")
                    .pop()
                    ?.toLowerCase()
                    .replace(/[^a-z0-9_-]/g, "-") ?? "",
                );
              setMode("yaml");
              setImport(false);
            }}
          />
        ) : mode === "form" && parsed.doc ? (
          <Builder
            images={images}
            text={draft.source}
            parsed={parsed.doc}
            change={(source) => edit({ source })}
            code={() => setMode("yaml")}
          />
        ) : (
          <div inert={busy || !!job || !!plan?.rollback}>
            <ComposeCode
              text={draft.source}
              change={(source) => edit({ source })}
            />
            {parsed.error && (
              <Notice error>
                {tr("composeFixYaml")} {parsed.error}
              </Notice>
            )}
          </div>
        )}
        <details>
          <summary>{tr("composeContext")}</summary>
          <HostPath
            label={tr("composeDirectory")}
            value={draft.directory}
            change={(directory) => edit({ directory })}
          />
          <details>
            <summary>{tr("composeEnv")}</summary>
            <textarea
              aria-label=".env"
              spellCheck={false}
              value={draft.env}
              onChange={(e) => edit({ env: e.target.value })}
            />
          </details>
        </details>
        {name && (
          <label className="compose-refresh">
            <input
              type="checkbox"
              checked={refreshImages}
              onChange={(event) => {
                reset();
                setRefresh(event.target.checked);
              }}
            />
            {tr("refreshImages")}
          </label>
        )}
      </fieldset>
      <div ref={review} tabIndex={-1} hidden={!choosing && !plan && !error}>
        {choosing && discovery && (
          <fieldset className="compose-fields" disabled={busy || !!job}>
            <ReusePicker
              info={discovery}
              selection={selection}
              change={(reuse) => {
                setError("");
                setDraft((d) => ({ ...d, reuse }));
              }}
            />
          </fieldset>
        )}
        {error && <Notice error>{error}</Notice>}
        {plan && (
          <section className="compose-plan">
            <BackupImpact plan={plan} />
            <Connections bindings={plan.reuse ?? []} updated={plan.updated} />
            <h3>{tr(plan.rollback ? "rollbackPlan" : "composePlan")}</h3>
            <p>
              {tr(
                plan.rollback
                  ? "rollbackHint"
                  : refreshImages
                    ? "refreshHint"
                    : "composeLocalOnly",
              )}
            </p>
            <ul>
              {plan.images.map((i) => (
                <li key={i.reference}>
                  <strong>{i.reference}</strong> ·{" "}
                  {tr("composeImage." + i.status)}
                </li>
              ))}
            </ul>
            {plan.services.map((s) => (
              <div key={s.name}>
                <strong>{s.name}</strong> · {tr("plan." + s.change)}{" "}
                <span>{s.image}</span>
                {[...(s.ports ?? []), ...(s.mounts ?? [])].map((v, i) => (
                  <small key={i}>{v}</small>
                ))}
              </div>
            ))}
          </section>
        )}
      </div>
      <div className="compose-line">
        {job ? (
          <p role="status">
            {unknown
              ? tr("composeUnknown")
              : result?.status === "running"
                ? tr("composeRunning")
                : result?.status === "queued"
                  ? tr("composeQueued")
                  : tr("composeChecking")}
          </p>
        ) : (
          <>
            {discovery && plan && (
              <Button
                disabled={busy}
                onClick={() => {
                  beforeChoice.current = selection;
                  setPlan(undefined);
                  setError("");
                  setChoosing(true);
                  op.current = "";
                }}
              >
                {tr("reuse.change")}
              </Button>
            )}
            {choosing && (
              <Button
                disabled={busy}
                onClick={() => edit({ reuse: beforeChoice.current })}
              >
                {tr("cancel")}
              </Button>
            )}
            {!plan &&
              !choosing &&
              draft.previous &&
              !dirty &&
              !importing &&
              !refreshImages && (
                <Button
                  disabled={!ready || busy}
                  onClick={() => void check(true)}
                >
                  {tr("reviewPrevious")}
                </Button>
              )}
            {plan?.rollback && (
              <Button disabled={busy} onClick={reset}>
                {tr("cancel")}
              </Button>
            )}
            {!plan ? (
              <Button
                className="primary"
                disabled={
                  !ready ||
                  busy ||
                  !target ||
                  !parsed.doc ||
                  importing ||
                  !!(
                    choosing &&
                    discovery &&
                    (!validSelection(discovery, selection) ||
                      selection.some((b) => !b.clients.length))
                  )
                }
                onClick={() => void check()}
              >
                <Icon path={mdiCheck} />
                {tr(
                  busy ? "checking" : choosing ? "reuse.plan" : "composeCheck",
                )}
              </Button>
            ) : (
              <Button
                className="primary"
                disabled={!ready || busy || unavailable}
                onClick={() => void apply()}
              >
                <Icon path={mdiPlay} />
                {plan.rollback
                  ? tr("restoreDeployment")
                  : missing
                    ? tr("composeFetchLaunch", { count: String(missing) })
                    : tr(name ? "composeApply" : "composeLaunch")}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
