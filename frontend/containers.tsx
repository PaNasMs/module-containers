import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useBlocker } from "react-router-dom";
import * as Tabs from "@radix-ui/react-tabs";
import {
  mdiDocker,
  mdiConsoleLine,
  mdiPlus,
  mdiCodeBraces,
  mdiRefresh,
  mdiPlay,
  mdiPause,
  mdiStop,
  mdiRestart,
  mdiDeleteOutline,
  mdiTextBoxOutline,
  mdiInformationOutline,
  mdiChartBoxOutline,
  mdiCogOutline,
  mdiFolderOutline,
  mdiDownload,
  mdiOpenInNew,
  mdiLoading,
  mdiCheckCircleOutline,
  mdiAlertCircleOutline,
  mdiLayersOutline,
  mdiLan,
  mdiDatabaseOutline,
  mdiFormatListChecks,
} from "@mdi/js";
import {
  Button,
  Icon,
  Notice,
  FolderPicker,
  bytes,
  SectionNav,
} from "@panasms/ui";
import { request } from "@panasms/client";
import { registerModule, type BackgroundIndicatorProps } from "@panasms/runtime";
import { locale, registerTranslations, registerServerMessages, translator } from "@panasms/i18n";
import en from "./locales/en.json";
import ru from "./locales/ru.json";
import uk from "./locales/uk.json";
import "./containers.css";
import {Console, Registries} from "./controls";
import {Modal} from "./container-dialog";
import {BackupImpact, ComposeEditor} from "./compose-editor";
registerTranslations("containers", { en, ru, uk });
const tr = translator("containers");
registerServerMessages("containers", Object.entries(en).filter(([key]) => key.startsWith("recovery.") || key.startsWith("server.")).map(([key, value]) => ({ key, en: value })));
const api = <T,>(path: string, body?: unknown) =>
  request<T>("module-api/containers/" + path, body ? "POST" : "GET", body);
type Container = {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  HealthStatus?: string;
  ExitCode?: number;
  OOMKilled?: boolean;
  Labels: Record<string, string>;
  Ports: {
    IP: string;
    PrivatePort: number;
    PublicPort: number;
    Type: string;
  }[];
};
type PlatformCheck = { host: {os:string;architecture:string;variant?:string}; platforms: {os:string;architecture:string;variant?:string}[]; status: string };
type Project = {
  name: string;
  editor?: string;
  services?: { name: string; replicas: number }[];
  pending?: boolean;
  problem?: string;
  projectId?: string;
  revision?: string;
};
type State = {
  engine: {
    engine: string;
    compose: string;
    compatible: boolean;
    reachable: boolean;
    problem: string;
    missing: string[];
    canInstall: boolean;
    canStart: boolean;
    dataRoot: string;
  };
  containers: Container[];
  projects: Project[];
  images: { Id: string; RepoTags: string[]; Size: number; platformCheck?: PlatformCheck }[];
  networks: { Id: string; Name: string; Driver: string }[];
  volumes: { Name: string; Driver: string }[];
  migration: null | { old: string; new: string; phase: string };
};
type Job = {
  displayName?: string;
  id: string;
  action: string;
  target: string;
  status: string;
  stage: string;
  error?: string;
  created: string;
};
type Action = { action: string; target?: string; [key: string]: unknown };
const stateKey = ["containers", "state"];
const jobsKey = ["containers", "jobs"];
function useStateData() {
  return useQuery({
    queryKey: stateKey,
    queryFn: () => api<State>("state"),
    staleTime: 10000,
    retry: 1,
  });
}
function useJobs() {
  return useQuery({
    queryKey: jobsKey,
    queryFn: () => api<Job[]>("jobs"),
    staleTime: 5000,
    retry: 1,
  });
}
const phaseKeys: Record<string, string> = {
  Preparing: "preparing",
  "Installing Docker components": "phase.packages",
  "Checking package changes": "phase.check",
  "Validating Compose": "phase.compose",
  "Downloading images and starting services": "phase.deploy",
  "Downloading image and inspecting exposed ports": "phase.pull",
  "Stopping containers for storage transfer": "phase.stop",
  "Copying Docker data; original files are preserved": "phase.copy",
  "Starting Docker at the new location": "phase.start",
};
function actionLabel(action: string) {
  const key: Record<string, string> = {
    setup: "install",
    "engine.start": "engineStart",
    "storage.move": "move",
    "storage.recover": "recover",
    "project.save": "addCompose",
    "project.apply":"addCompose",
    "image.create": "addImage",
    "image.pull": "pull",
  };
  return tr(key[action] || action.split(".").at(-1) || action);
}
function jobName(job: Job) {
  const name = job.displayName || job.target;
  if (name && !/^(sha256:)?[a-f0-9]{12,64}$/.test(name)) return name;
  const kind = job.action === "image.create" ? "container" : job.action.split(".")[0];
  return tr("object." + (['image', 'container', 'project', 'network', 'volume'].includes(kind) ? kind : 'docker'));
}
function completionMessage(job: Job) {
  const kind = job.action === "image.create" ? "container" : job.action.split(".")[0];
  const action = job.action.split(".")[1];
  const object = tr("object." + (['image', 'container', 'project', 'network', 'volume'].includes(kind) ? kind : 'docker'));
  const label = jobName(job);
  const subject = label === object ? object : object + " «" + label + "»";
  if (job.status !== "succeeded") return `${tr("failed")} · ${actionLabel(job.action)} · ${subject}`;
  if (job.action === "image.create") return tr("containerStarted", { name: label });
  const result = ['remove','start','stop','restart','pull','save','create'].includes(action) ? tr("result." + action) : tr("done");
  return `${subject}: ${result}`;
}
const phaseLabel = (job: Job) =>
  job.stage.startsWith("Checking registry: ")?tr("composeRegistry")+" · "+job.stage.slice("Checking registry: ".length):job.stage.startsWith("Downloading missing image: ")?tr("pull")+" · "+job.stage.slice("Downloading missing image: ".length):job.stage==="Starting services from local images"?tr("composeLaunch"):phaseKeys[job.stage] ? tr(phaseKeys[job.stage]) : actionLabel(job.action);
const problem = (st: State["engine"]) =>
  st.problem.startsWith("Missing components:")
    ? tr("missing", { packages: st.missing.join(", ") })
    : st.problem === "Installing Docker components" ? tr("phase.packages")
    : st.problem === en["composeUnavailable"] ? tr("composeUnavailable")
    : st.problem === en["recovery.interrupted"] ? tr("recovery.interrupted") : st.problem;
const toast = (text: string) =>
  window.dispatchEvent(new CustomEvent("panasms:toast", { detail: text }));
function operationID() {
  const v = new Uint8Array(16);
  crypto.getRandomValues(v);
  return Array.from(v, (x) => x.toString(16).padStart(2, "0")).join("");
}
function ActionIcon({
  icon,
  label,
  shortLabel,
  onClick,
  disabled = false,
}: {
  icon: string;
  label: string;
  shortLabel?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button title={label} data-action-label={shortLabel} onClick={onClick} disabled={disabled}>
      <Icon path={icon} />
    </Button>
  );
}
function Background({ reportActivity }: BackgroundIndicatorProps) {
  const q = useQueryClient();
  const jobs = useJobs();
  const previous = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    let ws: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    let delay = 1000;
    const refresh = () => {
      void q.invalidateQueries({ queryKey: jobsKey });
      void q.invalidateQueries({ queryKey: stateKey });
    };
    const connect = () => {
      ws = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/v1/module-api/containers/events`,
      );
      ws.onopen = () => { delay = 1000; refresh(); };
      ws.onmessage = refresh;
      ws.onerror = () => ws?.close();
      ws.onclose = (event) => {
        if (stopped) return;
        if (event.code === 1008) { q.clear(); location.assign("/login"); return; }
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [q]);
  useEffect(() => {
    if (!jobs.data) return;
    if (previous.current)
      for (const j of jobs.data) {
        if (previous.current[j.id] === "running" && j.status !== "running")
          toast(
            completionMessage(j) + (j.status === "failed" && j.error ? ": " + (j.error.length > 300 ? j.error.slice(0, 300) + "…" : j.error) : ""),
          );
      }
    previous.current = Object.fromEntries(
      jobs.data.map((j) => [j.id, j.status]),
    );
  }, [jobs.data]);
  useEffect(() => {
    reportActivity?.((jobs.data ?? [])
      .filter((job) => job.status === "running" || job.status === "queued")
      .map((job) => ({ id: job.id })));
  }, [jobs.data, reportActivity]);
  if (reportActivity) return null;
  const active = jobs.data?.find((j) => j.status === "running");
  if (!active) return null;
  return (
    <Link
      className="ongoing-task"
      to="/containers/tasks"
      title={`${tr("title")} · ${jobName(active)} · ${phaseLabel(active)}`}
      aria-label={`${tr("title")} · ${phaseLabel(active)}`}
    >
      <Icon path={mdiLoading} />
    </Link>
  );
}
function Tasks() {
  const data = useJobs();
  if (data.isPending) return <p>{tr("loading")}</p>;
  return (
    <div className="containers-jobs">
      {data.error && <Notice error>{data.error.message}</Notice>}
      {[...(data.data ?? [])].reverse().map((j) => (
        <article key={j.id}>
          <div>
            <Icon
              path={
                j.status === "succeeded"
                  ? mdiCheckCircleOutline
                  : j.status === "running"
                    ? mdiLoading
                    : mdiAlertCircleOutline
              }
            />
            <strong>{jobName(j)}</strong>
            <span>{tr(j.status)}</span>
          </div>
          <small>
            {actionLabel(j.action)} · {new Date(j.created).toLocaleString()}
          </small>
          {j.status === "running" && <p role="status">{phaseLabel(j)}</p>}
          {j.status === "succeeded" && j.action.startsWith("storage.") && <p>{j.stage}</p>}
          {j.error && <p className="error-text">{j.error}</p>}
        </article>
      ))}
    </div>
  );
}
function TaskContribution() {
  const jobs = useJobs();
  if (!jobs.data?.length) return null;
  return (
    <section className="containers-module">
      <h3><Link to="/containers/tasks">{tr("title")}</Link></h3>
      <Tasks />
    </section>
  );
}
function Confirmation({
  a,
  name,
  disabled = false,
  onClose,
}: {
  a: Action;
  name: string;
  disabled?: boolean;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const q = useQueryClient();
  const id = useRef(operationID());
  async function submit() {
    if (disabled || busy) return;
    setBusy(true);
    setError("");
    try {
      await api("action", { ...a, displayName: name, id: id.current });
      void q.invalidateQueries({ queryKey: jobsKey });
      toast(tr("accepted"));
      onClose();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }
  const isRemove = a.action.endsWith(".remove");
  const moving = a.action === "storage.move";
  const recovering = a.action === "storage.recover";
  const label = a.action.startsWith("project.") ? tr(a.action, { name }) : `${actionLabel(a.action)} · ${name}`;
  return (
    <Modal
      compact
      title={label}
      busy={busy}
      close={onClose}
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose}>
            {tr("cancel")}
          </Button>
          <Button
            className={isRemove ? "danger" : "primary"}
            disabled={disabled}
            onClick={() => void submit()}
          >
            {label}
          </Button>
        </>
      }
    >
      <p>
        <strong>{name}</strong>
      </p>
      <p>
        {tr(
          moving
            ? "moveHint"
            : recovering
              ? "recoverHint"
              : isRemove
                ? a.action === "volume.remove"
                  ? "volumeWarning"
                  : a.action === "container.remove"
                    ? "containerWarning"
                    : a.action === "project.remove"
                      ? "project.removeWarning"
                      : "resourceWarning"
                : a.action.endsWith(".restart")
                  ? "restartHint"
                  : "stopHint",
        )}
      </p>
      {disabled && <Notice>{tr("inventory.changesUnavailable")}</Notice>}
      {error && <Notice error>{error}</Notice>}
    </Modal>
  );
}
function Inspector({
  id,
  name,
  mode,
  onClose,
}: {
  id: string;
  name: string;
  mode: string;
  onClose: () => void;
}) {
  const data = useQuery({
    queryKey: ["containers", mode, id],
    queryFn: () => api<any>(mode + "?id=" + encodeURIComponent(id)),
  });
  return (
    <Modal
      title={`${tr(mode === "inspect" ? "details" : mode)} · ${name}`}
      close={onClose}
    >
      {data.isPending ? (
        <p>{tr("loading")}</p>
      ) : data.error ? (
        <Notice error>{data.error.message}</Notice>
      ) : (
        <pre className="containers-output">
          {mode === "logs"
            ? data.data.text || tr("noLogs")
            : JSON.stringify(data.data, null, 2)}
        </pre>
      )}
    </Modal>
  );
}
function PlatformStatus({ check }: { check?: PlatformCheck }) {
  const status = check?.status || "unknown";
  const label = tr("platform."+status);
  const platforms = check?.platforms.map(p=>[p.os,p.architecture,p.variant].filter(Boolean).join("/")).join(", ") || tr("platform.unknown");
  const host = check?.host ? [check.host.os,check.host.architecture,check.host.variant].filter(Boolean).join("/") : "";
  return <span className={"image-platform " + status} title={`${label}${host ? " · NAS: "+host : ""}`}>
    <Icon path={status === "compatible" ? mdiCheckCircleOutline : status === "incompatible" ? mdiAlertCircleOutline : mdiInformationOutline} size={18} />
    <span>{platforms}<small>{label}</small></span>
  </span>;
}
function RemotePlatform({ image }: { image: string }) {
  const [reference,setReference] = useState("");
  useEffect(()=>{ setReference(""); const timer=setTimeout(()=>setReference(image),500);return()=>clearTimeout(timer); },[image]);
  const check = useQuery({queryKey:["containers","platform",reference],queryFn:()=>api<PlatformCheck>("images/platform?image="+encodeURIComponent(reference)),enabled:!!reference && reference === image,staleTime:60000,retry:false});
  return <div className="image-platform-check" role="status">
    {!reference || reference !== image || check.isFetching ? tr("platform.checking") : <PlatformStatus check={check.data} />}
    {check.isError && <Button onClick={()=>void check.refetch()}>{tr("refresh")}</Button>}
  </div>;
}
function ImageTags({ repository, tag, onChange, showReference }: { repository: string; tag: string; onChange: (tag: string) => void; showReference: boolean }) {
  const hub = /^(?:docker\.io\/)?(?:[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(repository);
  const [manual, setManual] = useState(false);
  const tags = useInfiniteQuery({
    queryKey: ["containers", "image-tags", repository],
    queryFn: ({ pageParam }) => api<{tags:string[];more:boolean}>("images/tags?repository="+encodeURIComponent(repository)+"&page="+pageParam),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => last.more ? pages.length + 1 : undefined,
    enabled: hub,
    staleTime: 60000,
    retry: false,
  });
  const options = [...new Set([tag, ...(tags.data?.pages.flatMap(p => p.tags) ?? [])])].filter(Boolean);
  return <div className="container-tag-picker">
    <label className="field">{tr("imageTag")}
      {hub && !manual && !tags.isError ? <select value={tag} onChange={(e) => e.target.value === "__manual" ? setManual(true) : onChange(e.target.value)}>
        {options.map(t => <option key={t} value={t}>{t}</option>)}
        <option value="__manual">{tr("tagManual")}</option>
      </select> : <input value={tag} onChange={(e) => onChange(e.target.value)} placeholder="8.4" maxLength={128} />}
      {tag === "latest" && <small>{tr("tagHint")}</small>}
    </label>
    {tags.isFetching && <p className="muted" role="status">{tr("tagsLoading")}</p>}
    {hub && tags.isError && <p role="status">{tr("tagsError")}</p>}
    {hub && tags.hasNextPage && <Button disabled={tags.isFetchingNextPage} onClick={() => void tags.fetchNextPage()}>{tr("tagsMore")}</Button>}
    {showReference && <p className="container-image-reference"><span className="muted">{tr("imageSelected")}</span> <strong>{repository}:{tag}</strong></p>}
  </div>;
}
function ImagePicker({
  value, onChange, hint = "imageSearchHint", disabled = false, browse = true,
  previewPlatform = true, tagReference, invalid = false, describedBy, inputRef, onCheck,
}: {
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  disabled?: boolean;
  browse?: boolean;
  previewPlatform?: boolean;
  tagReference?: string;
  invalid?: boolean;
  describedBy?: string;
  onCheck?: () => void;
  inputRef?: import("react").RefObject<HTMLInputElement | null>;
}) {
  const [term, setTerm] = useState("");
  const [selected, setSelected] = useState("");
  const input = value.trim();
  const reference = tagReference || input;
  const colon = reference.lastIndexOf(":");
  const hasTag = !reference.includes("@") && colon > reference.lastIndexOf("/");
  const repository = hasTag ? reference.slice(0, colon) : reference;
  const tag = hasTag ? reference.slice(colon + 1) : "latest";
  const searchable = browse && !disabled && input.length >= 2 && input.length <= 100 && /^[a-zA-Z0-9][a-zA-Z0-9_/-]*$/.test(input) && input !== selected;
  useEffect(() => {
    setTerm("");
    if (!searchable) return;
    const timer = setTimeout(() => setTerm(input), 400);
    return () => clearTimeout(timer);
  }, [input, searchable]);
  const results = useQuery({
    queryKey: ["containers", "image-search", term],
    queryFn: () => api<{ name: string; description: string; is_official: boolean; star_count: number }[]>("images/search?term=" + encodeURIComponent(term)),
    enabled: searchable && term === input,
    staleTime: 60000,
    retry: false,
  });
  const visible = searchable && term === input;
  return <div className="container-image-picker">
    <label className="field"><span id="container-image-label">{tr("image")}</span>
      <input ref={inputRef} value={value} onKeyDown={event => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing && !disabled && input && onCheck) {
          event.preventDefault();
          onCheck();
        }
      }} onChange={(e) => { setSelected(""); onChange(e.target.value); }} placeholder="nginx, ghcr.io/owner/image:tag" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={512} readOnly={disabled} aria-labelledby="container-image-label" aria-invalid={invalid || undefined} aria-describedby={["container-image-hint", describedBy].filter(Boolean).join(" ")} />
      <small id="container-image-hint">{tr(hint)}</small>
    </label>
    {!disabled && (tagReference || (browse && (selected || hasTag || (previewPlatform && input.includes(".") && input.includes("/"))))) && !reference.includes("@") && <ImageTags key={repository} repository={repository} tag={tag} showReference={previewPlatform} onChange={(next) => { setSelected(repository); onChange(repository + ":" + next); }} />}
    {!disabled && (tagReference || (previewPlatform && (selected || hasTag || input.includes("@") || (input.includes(".") && input.includes("/"))))) && reference && !reference.endsWith(":") && <RemotePlatform image={reference} />}
    {searchable && (!visible || results.isFetching) && <p role="status" className="muted">{tr("imageSearching")}</p>}
    {visible && results.isError && <div role="status"><p>{tr("imageSearchError")}</p><Button onClick={() => void results.refetch()}>{tr("refresh")}</Button></div>}
    {visible && results.isSuccess && !results.isFetching && <>
      <p className="muted" role="status">{tr(results.data.length ? "imageSearchResults" : "imageSearchEmpty")}</p>
      <ul className="container-image-results" aria-label={tr("imageSearchResults")}>
        {results.data.map((item) => <li key={item.name}><button type="button" onClick={() => { setSelected(item.name); onChange(item.name + ":latest"); }}>
          <span className="container-image-result-title"><strong>{item.name}</strong>{item.is_official && <small>{tr("imageOfficial")}</small>}<small>★ {item.star_count}</small></span>
          {item.description && <span className="muted">{item.description}</span>}
        </button></li>)}
      </ul>
    </>}
  </div>;
}

type ImageResolution = { reference: string; id?: string };
type ImageDownload = { id: string; reference: string; accepted: boolean };
const imageDownloads = new Map<string, ImageDownload>();
const errorStatus = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error ? error.status : undefined;

function useImageChoice(state: ReturnType<typeof useStateData>, initial: string, invalid: boolean) {
  const images = state.data?.images ?? [];
  const [selected, setSelected] = useState(initial);
  const detail = useImageConfig(selected);
  const [value, setValue] = useState(() => images.find(image => image.Id === selected)?.RepoTags?.find(tag => tag !== "<none>:<none>") || selected);
  const initialValue = useRef(value);
  const [resolution, setResolution] = useState<ImageResolution>();
  const [attempt, setAttempt] = useState<ImageDownload>();
  const [reading, setReading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [badReference, setBadReference] = useState(false);
  const [readResult, setReadResult] = useState(false);
  const inFlight = useRef(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const cache = useQueryClient();
  const job = useQuery({
    queryKey: ["containers", "image-download", attempt?.id],
    queryFn: async () => {
      if (!attempt) throw new Error(tr("imageDownloadUnknown"));
      const current = await api<Job>("jobs?id=" + encodeURIComponent(attempt.id));
      if (current?.id !== attempt.id || current.action !== "image.pull" || current.target !== attempt.reference ||
          !["queued", "running", "succeeded", "failed", "cancelled", "interrupted"].includes(current.status)) {
        throw new Error(tr("imageDownloadUnknown"));
      }
      return current;
    },
    enabled: !!attempt && !submitting,
    networkMode: "always",
    retry: false,
    refetchOnReconnect: true,
    refetchInterval: query => query.state.error && errorStatus(query.state.error) === 404 ? false : 1500,
    gcTime: 0,
  });

  function change(value: string, id = "") {
    setValue(value);
    setResolution(undefined);
    setReadResult(false);
    setBadReference(false);
    setError("");
    setSelected(id);
  }

  async function check(reference = value, completed = false) {
    if (inFlight.current) return;
    if (!completed || readResult) imageInput.current?.focus();
    if (/[?#]|@.*\//.test(reference)) {
      setError(tr("imagePrivateAddress"));
      setBadReference(true);
      return;
    }
    inFlight.current = true;
    setReading(true);
    setError("");
    setBadReference(false);
    try {
      const found = await api<ImageResolution>("images/resolve?image=" + encodeURIComponent(reference.trim()));
      if (!found?.reference || typeof found.reference !== "string") throw new Error(tr("imageCheckError"));
      if (found.id) {
        setResolution(found);
        setReadResult(false);
        setSelected(found.id);
        return;
      }
      if (completed) throw new Error(tr("imageDownloadedUnavailable"));
      setResolution(found);
      const pending = imageDownloads.get(found.reference);
      if (pending) setAttempt(pending);
      else {
        const running = (cache.getQueryData<Job[]>(jobsKey) ?? []).find(job =>
          job.id !== attempt?.id && job.action === "image.pull" && job.target === found.reference && ["queued", "running"].includes(job.status));
        if (running) setAttempt({ id: running.id, reference: found.reference, accepted: true });
      }
    } catch (e) {
      setError((e as Error).message);
      setBadReference(errorStatus(e) === 400);
      if (errorStatus(e) === 400) imageInput.current?.focus();
    } finally {
      setReading(false);
      inFlight.current = false;
    }
  }

  async function download(download: ImageDownload) {
    if (inFlight.current) return;
    inFlight.current = true;
    imageInput.current?.focus();
    setSubmitting(true);
    setError("");
    imageDownloads.set(download.reference, download);
    setAttempt(download);
    const accept = () => {
      const accepted = { ...download, accepted: true };
      imageDownloads.set(download.reference, accepted);
      setAttempt(accepted);
    };
    try {
      const result = await api<Job>("action", {
        id: download.id,
        action: "image.pull",
        target: download.reference,
        image: download.reference,
        displayName: download.reference,
        ifMissing: true,
      });
      if (result?.id === download.id) accept();
    } catch (e) {
      const status = errorStatus(e);
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) {
        imageDownloads.delete(download.reference);
        setAttempt(undefined);
        setError((e as Error).message);
      }
    } finally {
      void cache.invalidateQueries({ queryKey: jobsKey });
      void cache.invalidateQueries({ queryKey: ["containers", "image-download", download.id] });
      setSubmitting(false);
      inFlight.current = false;
    }
  }

  useEffect(() => {
    if (submitting || !attempt || job.isError || !job.data) return;
    if (job.data.status === "running" || job.data.status === "queued") {
      if (attempt.accepted) return;
      const accepted = { ...attempt, accepted: true };
      imageDownloads.set(attempt.reference, accepted);
      setAttempt(accepted);
      return;
    }
    if (!["succeeded", "failed", "cancelled", "interrupted"].includes(job.data.status)) return;
    imageDownloads.delete(attempt.reference);
    setAttempt(undefined);
    if (job.data.status === "succeeded") {
      setReadResult(true);
      void cache.invalidateQueries({ queryKey: stateKey });
      void check(attempt.reference, true);
    } else {
      setError(job.data.error || tr("imageDownloadFailed", { image: attempt.reference }));
    }
  }, [attempt, job.data, job.isError, submitting]);

  const busy = reading || submitting || !!attempt;
  const unknown = !!attempt && job.isError;
  const missingJob = unknown && errorStatus(job.error) === 404;
  const expired = missingJob && attempt.accepted;
  const canRepeat = missingJob && !attempt.accepted;
  function clearAttempt() {
    if (attempt && imageDownloads.get(attempt.reference)?.id === attempt.id) imageDownloads.delete(attempt.reference);
    setAttempt(undefined);
    setResolution(undefined);
  }
  const retryResult = readResult && !selected ? resolution : undefined;
  function primary(): { label: string; run?: () => void } | null {
    if (submitting || reading) return { label: "loading" };
    if (attempt) {
      if (expired) return {
        label: "imageCheck",
        run: job.isFetching ? undefined : () => {
          clearAttempt();
          void check(attempt.reference);
        },
      };
      if (canRepeat) return { label: "imageRetryDownload", run: job.isFetching ? undefined : () => void download(attempt) };
      if (unknown) return { label: "imageCheckDownload", run: job.isFetching ? undefined : () => void job.refetch() };
      return { label: "imageDownloadBusy" };
    }
    if (selected) {
      if (detail.isFetching || detail.isPending) return { label: "imageLoadingConfig" };
      if (detail.isError) return { label: "retry", run: () => { imageInput.current?.focus(); void detail.refetch(); } };
      return null;
    }
    if (retryResult) return { label: "retry", run: () => void check(retryResult.reference, true) };
    if (resolution) return {
      label: error ? "imageRetryDownload" : "imageDownload",
      run: () => void download({ id: operationID(), reference: resolution.reference, accepted: false }),
    };
    return { label: "imageCheck", run: value.trim() ? () => void check() : undefined };
  }

  const field = <section className="container-image-choice">
    <ImagePicker
      value={value}
      inputRef={imageInput}
      onCheck={!resolution && !selected ? () => void check() : undefined}
      onChange={change}
      hint="imageChoiceHint"
      disabled={busy}
      browse={!selected && !resolution}
      previewPlatform={false}
      tagReference={!selected && !readResult ? resolution?.reference : undefined}
      invalid={invalid || badReference}
      describedBy={invalid ? "container-image-error" : error ? "container-image-choice-error" : undefined}
    />
    {selected && <p className="container-image-reference" role="status">
      <span className="muted">{tr("imageSelected")}</span>{" "}
      <strong>{resolution?.reference || value}</strong>
    </p>}
    <details className="container-image-local">
      <summary>{tr("imageBrowseLocal")}</summary>
      {state.error && <p role="status">{state.error.message} <Button onClick={() => void state.refetch()}>{tr("refresh")}</Button></p>}
      {state.isPending && <p role="status">{tr("loading")}</p>}
      {state.isSuccess && !images.length && <p>{tr("imageNoLocal")}</p>}
      {!!images.length && <label className="field">{tr("localImage")}
        <select value={selected} disabled={busy} onChange={(event) => {
          const image = images.find(item => item.Id === event.target.value);
          if (image) change(image.RepoTags?.find(tag => tag !== "<none>:<none>") || image.Id, image.Id);
        }}>
          <option value="" disabled>{tr("selectImage")}</option>
          {images.map(image => <option key={image.Id} value={image.Id} disabled={image.platformCheck?.status === "incompatible"}>
            {image.RepoTags?.filter(tag => tag !== "<none>:<none>").join(", ") || `${tr("untagged")} · ${image.Id.replace(/^sha256:/, "").slice(0, 12)}`} · {image.platformCheck?.platforms.map(platform => [platform.os, platform.architecture, platform.variant].filter(Boolean).join("/")).join(", ") || tr("platform.unknown")}{image.platformCheck?.status === "incompatible" ? " · " + tr("platform.incompatible") : ""}
          </option>)}
        </select>
      </label>}
    </details>
    {!selected && resolution && !busy && !readResult && <p className="container-image-reference">{tr("imageNeedsDownload", { image: resolution.reference })}</p>}
    <div role="status">
      {reading && tr(readResult ? "imageLoadingConfig" : "imageCheckingLocal")}
      {attempt && !submitting && (expired ? tr("imageJobExpired") : unknown ? tr("imageDownloadUnknown") : tr(job.data?.status === "queued" ? "imageQueued" : attempt.accepted || job.data ? "imageDownloading" : "imageCheckingDownload", { image: attempt.reference }))}
    </div>
    {attempt?.accepted && !expired && !submitting && <p className="container-image-reference muted">{tr("imageDownloadContinues")}</p>}
    {error && <p role="alert" className="error-text" id={invalid ? undefined : "container-image-choice-error"}>{error}</p>}
    <div className="container-image-choice-actions">
      {canRepeat && !submitting && <Button disabled={job.isFetching} onClick={() => void job.refetch()}>{tr("imageCheckDownload")}</Button>}
      {unknown && !submitting && <Button onClick={() => {
        clearAttempt();
        imageInput.current?.focus();
        change("");
      }}>{tr("imageChooseDifferent")}</Button>}
    </div>
  </section>;
  return { selected, detail, field, primary: primary(), submitting, dirty: value !== initialValue.current };
}
// taken: the container port number the backend replaced because it is in use on the NAS (local hint, never sent).
type PortDraft = {host:string;container:number;published:number;protocol:string;taken?:number};
type PortProbe = {free:boolean;suggested?:number};
type Problem = {field:string;index:number;error:string};
const wirePort = ({host,container,published,protocol}:PortDraft) => ({host,container,published,protocol});
type MountDraft = {source:string;target:string;readOnly:boolean};
type LocalConfig = {id:string; platformCheck:PlatformCheck; ports:PortDraft[];environment:Record<string,string>;volumes:string[];addresses:string[]};
type EditorSeed = {cpuPercent:number;memoryMiB:number;image:string; ports:PortDraft[]; environment:Record<string,string>; mounts:MountDraft[]; webPort:number; network:string};
function useImageConfig(selected: string) {
  // gcTime 0: proposed NAS ports reflect what is free when the form opens, not an earlier answer.
  return useQuery({queryKey:["containers","image-config",selected],queryFn:()=>api<LocalConfig>("images/config?image="+encodeURIComponent(selected)),enabled:!!selected,retry:false,staleTime:Infinity,gcTime:0,refetchOnWindowFocus:false});
}

function LockedImageEditor({initial, onChange}: {initial: EditorSeed; onChange: (value: Action | null) => void}) {
  const detail = useImageConfig(initial.image);
  return <LocalImageEditor initial={initial} onChange={onChange} selected={initial.image} detail={detail} />;
}

function LocalImageEditor({
  onChange, initial, selected, detail, imageField, problems = [],
}: {
  onChange: (value: Action | null) => void;
  initial?: EditorSeed;
  selected: string;
  detail: ReturnType<typeof useImageConfig>;
  imageField?: ReactNode;
  problems?: Problem[];
}) {
  const state=useStateData();
  const imageLocked = !imageField;
  const settings = useRef<HTMLHeadingElement>(null);
  const [config,setConfig]=useState<LocalConfig|null>(null);
  const [ports,setPorts]=useState<PortDraft[]>([]);
  const [env,setEnv]=useState<{key:string;value:string}[]>([]);
  const [mounts,setMounts]=useState<MountDraft[]>([]);
  const [touchedLimits,setTouchedLimits]=useState({cpu:false,memory:false});
  const [cpu,setCPU]=useState("");
  const [memory,setMemory]=useState("");
  const [web,setWeb]=useState(0);
  const [network,setNetwork]=useState("");
  const [folder,setFolder]=useState<number|null>(null);
  useEffect(()=>{
    if (!detail.data || detail.data.id!==selected || config?.id===selected) return;
    const seed=initial&&initial.image===selected?initial:undefined;
    setTouchedLimits({cpu:false,memory:false});
    setCPU(String(seed?.cpuPercent||""));setMemory(String(seed?.memoryMiB||""));
    setConfig(detail.data);setPorts(seed?.ports ?? detail.data.ports.map(p=>p.published!==p.container?{...p,taken:p.container}:p));
    setEnv(Object.entries(seed?.environment ?? detail.data.environment).map(([key,value])=>({key,value})));
    setMounts(seed?.mounts ?? detail.data.volumes.map(target=>({target,source:"",readOnly:false})));setWeb(seed?.webPort ?? 0);setNetwork(seed?.network ?? "");
  },[selected,detail.data]);
  // Ask the NAS which ports are free shortly after the mapping changes. The answer is advisory:
  // Apply stays available and the server checks again. Ports the edited container already holds are skipped.
  const probeKey=JSON.stringify(ports.map(p=>[p.host,p.container,p.published,p.protocol]));
  const [probe,setProbe]=useState<{key:string;rows:PortProbe[]}|null>(null);
  const loaded=!!config&&config.id===selected;
  useEffect(() => {
    if (!loaded || imageLocked || selected === initial?.image || !settings.current) return;
    const dialog = settings.current.closest('[role="dialog"]');
    if (!dialog?.contains(document.activeElement) || !document.activeElement?.closest(".container-image-choice")) return;
    settings.current.focus();
    settings.current.scrollIntoView({ block: "center" });
  }, [loaded, selected, imageLocked, initial?.image]);
  useEffect(()=>{
    if(!loaded||!ports.length||ports.length>32)return;
    let cancelled=false;
    const timer=setTimeout(()=>{
      api<{ports:PortProbe[]}>("ports/check",{ports:ports.map(wirePort)}).then(r=>{if(!cancelled)setProbe({key:probeKey,rows:r.ports})}).catch(()=>{});
    },500);
    return()=>{cancelled=true;clearTimeout(timer)};
  },[probeKey,loaded]);
  const own=(p:PortDraft)=>!!initial&&imageLocked&&initial.ports.some(o=>o.host===p.host&&o.published===p.published&&o.protocol===p.protocol);
  const busyPort=(i:number)=>probe?.key===probeKey&&probe.rows[i]&&!probe.rows[i].free&&!own(ports[i])?probe.rows[i]:undefined;
  const validCPU=cpu===""||(/^\d+$/.test(cpu)&&+cpu>=1&&+cpu<=102400);
  const originalMemory=imageLocked&&initial?.image===selected&&Number.isFinite(initial.memoryMiB)&&memory===String(initial.memoryMiB);
  const validMemory=memory===""||originalMemory||(/^\d+$/.test(memory)&&+memory>=6&&+memory<=1048576);
  const valid=validCPU&&validMemory&&!!config && config.id===selected && config.platformCheck.status==="compatible" &&
    ports.every(p=>p.container>=1&&p.container<=65535&&p.published>=1&&p.published<=65535) &&
    env.every(e=>!!e.key&&!e.key.includes("=")) && new Set(env.map(e=>e.key)).size===env.length &&
    mounts.every(m=>!m.source||(m.target.startsWith("/")&&m.target!=="/")) &&
    new Set(mounts.filter(m=>m.source).map(m=>m.target)).size===mounts.filter(m=>m.source).length;
  useEffect(()=>{
    onChange(valid&&folder===null?{action:"image.create",cpuPercent:Number(cpu),memoryMiB:Number(memory),image:selected,ports:ports.map(wirePort),environment:Object.fromEntries(env.map(e=>[e.key,e.value])),mounts:mounts.filter(m=>m.source),webPort:ports.some(p=>p.protocol==="tcp"&&p.published===web)?web:0,network}:null);
  },[valid,selected,ports,env,mounts,web,network,folder,cpu,memory]);
  function port(index:number,patch:Partial<PortDraft>){setPorts(rows=>rows.map((row,i)=>i===index?{...row,taken:undefined,...patch}:row))}
  const problem=(field:string,index=0)=>problems.filter(p=>p.field===field&&p.index===index);
  function mount(index:number,patch:Partial<MountDraft>){setMounts(rows=>rows.map((row,i)=>i===index?{...row,...patch}:row))}
  if(folder!==null)return <div><Button onClick={()=>setFolder(null)}>{tr("cancel")}</Button><FolderPicker policy="share" initialPath={mounts[folder].source} onChoose={source=>{mount(folder,{source});setFolder(null)}}/></div>;
  return <>
    {imageLocked ? (
      <label className="field">{tr("localImage")}<select disabled value={selected}>{state.data?.images.map(image=><option key={image.Id} value={image.Id}>{image.RepoTags?.filter(t=>t!=="<none>:<none>").join(", ")||tr("untagged")}</option>)}</select></label>
    ) : imageField}
    {problem("image").length>0&&<p className="error-text" id="container-image-error">{problem("image").map(p=>p.error).join(" ")}</p>}
    {imageLocked&&state.error&&<Notice error>{state.error.message}</Notice>}
    {detail.isFetching&&<p role="status">{tr("imageLoadingConfig")}</p>}
    {detail.error&&<div><Notice error>{detail.error.message}</Notice>{imageLocked&&<Button onClick={()=>void detail.refetch()}>{tr("retry")}</Button>}</div>}
    {config&&config.id===selected&&<>
      <PlatformStatus check={config.platformCheck}/>

      <section className="containers-editor"><div className="containers-editor-heading"><h3 ref={settings} tabIndex={-1}>{tr("ports")}</h3><ActionIcon icon={mdiPlus} label={tr("addPort")} onClick={()=>setPorts([...ports,{host:"0.0.0.0",container:80,published:8080,protocol:"tcp"}])}/></div>
        {!ports.length&&<p className="muted">{tr("noPorts")}</p>}
        {ports.length>0&&<div className="containers-port-row containers-column-head" aria-hidden="true">{["containerPort","hostPort","protocol","bindAddress"].map(k=><span key={k}>{tr(k)}</span>)}<span/></div>}
        {ports.map((p,i)=>{const failed=problem("ports",i),busy=failed.length?undefined:busyPort(i),note=failed.length||busy||p.taken!==undefined?"container-port-note-"+i:undefined;return <div className="containers-port-entry" key={i}><div className="containers-port-row">
          <label className="field"><span className="containers-row-label">{tr("containerPort")}</span><input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={5} value={p.container || ""} onChange={e=>{if(/^[0-9]{0,5}$/.test(e.target.value))port(i,{container:Number(e.target.value),taken:p.taken})}}/></label>
          <label className="field"><span className="containers-row-label">{tr("hostPort")}</span><input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={5} value={p.published || ""} aria-invalid={failed.length>0||!!busy||undefined} aria-describedby={note} onChange={e=>{if(/^[0-9]{0,5}$/.test(e.target.value))port(i,{published:Number(e.target.value)})}}/></label>
          <label className="field"><span className="containers-row-label">{tr("protocol")}</span><select value={p.protocol} onChange={e=>port(i,{protocol:e.target.value})}><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
          <label className="field"><span className="containers-row-label">{tr("bindAddress")}</span><select value={p.host} onChange={e=>port(i,{host:e.target.value})}>{config.addresses.map(a=><option key={a} value={a}>{a==="0.0.0.0"?tr("allInterfaces")+" · IPv4":a==="::"?tr("allInterfaces")+" · IPv6":a}</option>)}</select></label>
          <ActionIcon icon={mdiDeleteOutline} label={tr("remove")} onClick={()=>setPorts(ports.filter((_,n)=>n!==i))}/>
        </div>
          {failed.length>0?<p className="error-text" id={note}>{failed.map(f=>f.error).join(" ")}</p>
            :busy?<p className="error-text containers-port-note" id={note} role="status"><span>{tr("portTaken",{port:p.published,protocol:p.protocol})}</span>{!!busy.suggested&&<Button onClick={()=>port(i,{published:busy.suggested})}>{tr("usePort",{port:busy.suggested})}</Button>}</p>
            :p.taken!==undefined&&<p className="muted" id={note}>{tr("portProposed",{taken:p.taken,port:p.published})}</p>}
        </div>})}
        <label className="field">{tr("webPort")}<select value={ports.some(p=>p.protocol==="tcp"&&p.published===web)?web:0} aria-invalid={problem("webPort").length>0||undefined} aria-describedby={problem("webPort").length?"container-web-error":undefined} onChange={e=>setWeb(Number(e.target.value))}><option value={0}>{tr("none")}</option>{Array.from(new Set(ports.filter(p=>p.protocol==="tcp").map(p=>p.published))).map(p=><option key={p} value={p}>{p}</option>)}</select><small>{tr("webHint")}</small></label>
        {problem("webPort").length>0&&<p className="error-text" id="container-web-error">{problem("webPort").map(p=>p.error).join(" ")}</p>}
      </section>

      <section className="containers-editor"><div className="containers-editor-heading"><h3>{tr("volumesTitle")}</h3><ActionIcon icon={mdiPlus} label={tr("addMount")} onClick={()=>setMounts([...mounts,{source:"",target:"/data",readOnly:false}])}/></div><p className="muted">{tr("anonymousVolumeHint")}</p>
        {mounts.length>0&&<div className="containers-mount-row containers-column-head" aria-hidden="true">{["containerPath","hostFolder","accessMode"].map(k=><span key={k}>{tr(k)}</span>)}<span/></div>}
        {mounts.map((m,i)=><div className="containers-mount-row" key={i}><label className="field"><span className="containers-row-label">{tr("containerPath")}</span><input value={m.target} onChange={e=>mount(i,{target:e.target.value})}/></label><div className="field"><span className="containers-row-label">{tr("hostFolder")}</span><div className="containers-location"><span>{m.source||tr("unmapped")}</span><ActionIcon icon={mdiFolderOutline} label={tr("choose")} onClick={()=>setFolder(i)}/>{m.source&&<ActionIcon icon={mdiDeleteOutline} label={tr("unmap")} onClick={()=>mount(i,{source:""})}/>}</div></div><label className="field"><span className="containers-row-label">{tr("accessMode")}</span><select disabled={!m.source} value={m.readOnly?"ro":"rw"} onChange={e=>mount(i,{readOnly:e.target.value==="ro"})}><option value="rw">{tr("readWrite")}</option><option value="ro">{tr("readOnly")}</option></select></label><ActionIcon icon={mdiDeleteOutline} label={tr("remove")} onClick={()=>setMounts(mounts.filter((_,n)=>n!==i))}/></div>)}
      </section>
<details className="containers-editor containers-env-details"><summary>{tr("environmentTitle")} <span className="muted">· {env.length}</span></summary><div className="containers-editor-heading"><ActionIcon icon={mdiPlus} label={tr("addVariable")} onClick={()=>setEnv([...env,{key:"",value:""}])}/></div>
        {env.length>0&&<div className="containers-env-row containers-column-head" aria-hidden="true"><span>{tr("variableName")}</span><span>{tr("value")}</span><span/></div>}
        {env.map((entry,i)=><div className="containers-env-row" key={i}><label className="field"><span className="containers-row-label">{tr("variableName")}</span><input value={entry.key} onChange={e=>setEnv(env.map((r,n)=>n===i?{...r,key:e.target.value}:r))}/></label><label className="field"><span className="containers-row-label">{tr("value")}</span><input type={/password|secret|token/i.test(entry.key)?"password":"text"} autoComplete="off" value={entry.value} onChange={e=>setEnv(env.map((r,n)=>n===i?{...r,value:e.target.value}:r))}/></label><ActionIcon icon={mdiDeleteOutline} label={tr("remove")} onClick={()=>setEnv(env.filter((_,n)=>n!==i))}/></div>)}
      </details>
      <label className="field">{tr("network")}<select value={network} onChange={e=>setNetwork(e.target.value)}><option value="">{tr("defaultNetwork")}</option>{state.data?.networks.filter(n=>n.Driver==="bridge"&&n.Name!=="bridge").map(n=><option key={n.Id}>{n.Name}</option>)}</select></label>
      <section className="containers-editor">
        <h3>{tr("limits")}</h3>
        <p className="muted" id="limit-hint">{tr("limitsHint")} {tr("server.limits")}</p>
        <label className="field">{tr("cpuPercent")}<input type="text" inputMode="numeric" aria-describedby="limit-hint" aria-invalid={touchedLimits.cpu&&!validCPU} onBlur={()=>setTouchedLimits(prev=>({...prev,cpu:true}))} value={cpu} onChange={e=>setCPU(e.target.value)}/></label>
        <label className="field">{tr("memoryMiB")}<input type="text" inputMode="numeric" aria-describedby="limit-hint" aria-invalid={touchedLimits.memory&&!validMemory} onBlur={()=>setTouchedLimits(prev=>({...prev,memory:true}))} value={memory} onChange={e=>setMemory(e.target.value)}/></label>
      </section>
      {(!validCPU&&touchedLimits.cpu||!validMemory&&touchedLimits.memory)?<Notice error>{tr("server.limits")}</Notice>:validCPU&&validMemory&&!valid&&<Notice error>{tr("invalidConfiguration")}</Notice>}
    </>}
  </>;
}

type CreateDraft = { id: string; name: string; action: Action };
function Create({
  kind,
  name = "",
  seed,
  retryId,
  onAccepted,
  onClose,
}: {
  kind: string;
  name?: string;
  seed?: Action;
  retryId?: string;
  onAccepted?: (draft: CreateDraft) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState(name || String(seed?.target ?? ""));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [checking, setChecking] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const editorSeed = useRef<EditorSeed | undefined>(seed && {
    image: String(seed.image ?? ""),
    ports: (seed.ports as PortDraft[] | undefined) ?? [],
    environment: (seed.environment as Record<string, string> | undefined) ?? {},
    mounts: (seed.mounts as MountDraft[] | undefined) ?? [],
    cpuPercent: Number(seed.cpuPercent)||0, memoryMiB: Number(seed.memoryMiB)||0,
    webPort: Number(seed.webPort) || 0,
    network: String(seed.network ?? ""),
  });
  const acceptImage = useRef((value: Action | null) => {
    setImageAction(value);
    setProblems((current) => current.some((p) => p.field !== "name") ? current.filter((p) => p.field === "name") : current);
  });
  // After a refused submission move focus to the first thing to correct: the name field,
  // or the summary that lists the issues found further down the form.
  const [refused, setRefused] = useState(0);
  useEffect(() => {
    if (!refused) return;
    if (summary.current) summary.current.focus();
    else nameInput.current?.focus();
  }, [refused]);
  const [image, setImage] = useState("");
  const [imageAction, setImageAction] = useState<Action|null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const q = useQueryClient();
  const state = useStateData();
  const id = useRef(operationID());
  const choice = useImageChoice(state, editorSeed.current?.image ?? "", problems.some(p => p.field === "image"));
  const imageSubmitting = choice.submitting;
  const step = kind === "image" ? choice.primary : null;
  const validName = /^[a-z][a-z0-9_-]{1,47}$/.test(target);
  const dirty = !!(target !== name || image || imageAction || choice.dirty);
  const canSubmit = kind === "pull" ? !!image.trim() && !image.endsWith(":") :
    validName && (kind !== "image" || imageAction?.image === choice.selected);
  async function submit() {
    setError("");
    let a: Action = { action: kind + ".create", target };
    if (kind === "image") { if (!imageAction || imageAction.image !== choice.selected || imageSubmitting) return; a = {...imageAction, target, retryId}; }
    if (kind === "pull") a = { action: "image.pull", target: image, image };
    setBusy(true);
    try {
      const request = { ...a, displayName: kind === "pull" ? image : target, id: id.current };
      if (kind === "image") {
        // Validate while the form is still open: what the user can correct is shown beside its field.
        setChecking(true);
        const found = (await api<{ problems: Problem[] }>("action/check", request)).problems;
        setChecking(false);
        if (found.length) {
          const order = ["name", "image", "ports", "webPort", "general"];
          setProblems([...found].sort((x, y) => order.indexOf(x.field) - order.indexOf(y.field)));
          setRefused((n) => n + 1);
          return;
        }
      }
      await api("action", request);
      void q.invalidateQueries({ queryKey: jobsKey });
      toast(tr("accepted"));
      if (kind === "image") onAccepted?.({ id: id.current, name: target, action: a });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        name
          ? `${tr("edit")} · ${name}`
          : tr(
              kind === "image"
                  ? "addImage"
                  : kind === "pull"
                    ? "pull"
                    : "create",
            )
      }
      close={onClose}
      busy={busy || imageSubmitting}
      message={checking ? tr("checking") : imageSubmitting ? tr("imageRequestingDownload") : undefined}
      dirty={dirty}
      footer={
          <>
            <Button data-dialog-cancel onClick={onClose}>
              {tr("cancel")}
            </Button>
            <Button
              className="primary"
              onClick={step ? step.run : () => void submit()}
              disabled={busy || imageSubmitting || (step ? !step.run : !canSubmit)}
            >
              {tr(step?.label ?? (kind === "image" ? "imageCreate" : kind === "pull" ? "pull" : "apply"))}
            </Button>
          </>
      }
    >
      {error && <Notice error>{error}</Notice>}
      {problems.some((p) => p.field !== "name") && (
        <div ref={summary} tabIndex={-1} className="containers-problems">
          <Notice error>
            <strong>{tr("formProblems")}</strong>
            <ul>{problems.map((p, i) => <li key={i}>{p.error}</li>)}</ul>
          </Notice>
        </div>
      )}
        <div className="containers-form">
          {kind !== "pull" && (
            <label className="field">
              <span id="container-name-label">{tr("name")}</span>
              <input
                aria-labelledby="container-name-label"
                ref={nameInput}
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setProblems((current) => current.filter((p) => p.field !== "name"));
                }}
                disabled={!!name}
                maxLength={48}
                placeholder="my-app"
                autoFocus
                aria-invalid={problems.some((p) => p.field === "name") || undefined}
                aria-describedby={problems.some((p) => p.field === "name") ? "container-name-error" : kind === "image" && !validName ? "container-name-hint" : undefined}
              />
              {kind === "image" && !validName && !problems.some(p => p.field === "name") &&
                <small id="container-name-hint">{tr("server.nameRule")}</small>}
              {problems.some((p) => p.field === "name") && (
                <span className="error-text" id="container-name-error">
                  {problems.filter((p) => p.field === "name").map((p) => p.error).join(" ")}
                </span>
              )}
            </label>
          )}
          {kind === "pull" && <ImagePicker value={image} onChange={setImage} />}
          {kind === "image" && <LocalImageEditor onChange={acceptImage.current} initial={editorSeed.current} selected={choice.selected} detail={choice.detail} imageField={choice.field} problems={problems} />}
          {kind === "pull" && <p className="muted">{tr("imagePullHint")}</p>}
        </div>
    </Modal>
  );
}
export function DockerSettings() {
  const state = useStateData();
  const [root, setRoot] = useState("");
  const [picker, setPicker] = useState(false);
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const q = useQueryClient();
  const jobs = useJobs();
  const working = jobs.data?.some((j) => j.status === "running");
  async function install() {
    setBusy(true);
    setError("");
    try {
      await api("action", {
        id: operationID(),
        action: "setup",
        root,
        target: "Docker",
      });
      void q.invalidateQueries({ queryKey: jobsKey });
      toast(tr("accepted"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const st = state.data?.engine;
  return (
    <div className="containers-module containers-settings">
      <h2>{tr("settings")}</h2>
      {state.isPending && <p>{tr("loading")}</p>}
      {state.error && <Notice error>{state.error.message}</Notice>}
      {error && <Notice error>{error}</Notice>}
      {st && (
        <>
          <dl className="containers-facts">
            <dt>Docker Engine</dt>
            <dd>{st.engine || "—"}</dd>
            <dt>Compose</dt>
            <dd>{st.compose || "—"}</dd>
            <dt>{tr("status")}</dt>
            <dd>{tr(st.compatible ? "ready" : "unavailable")}</dd>
          </dl>
          {st.problem && <Notice>{problem(st)}</Notice>}
          <section>
            <h3>{tr("dataRoot")}</h3>
            <p className="muted">{tr("dataHint")}</p>
            <p className="muted">{tr("dataFolderHint")}</p>
            <div className="containers-location">
              <strong>{root || st.dataRoot || "—"}</strong>
              <ActionIcon
                icon={mdiFolderOutline}
                label={tr("choose")}
                onClick={() => setPicker(true)}
                disabled={working}
              />
            </div>
            {st.canInstall ? (
              <>
                <p>{tr("installHint")}</p>
                <p>{st.missing.join(", ")}</p>
                <Button
                  className="primary"
                  onClick={() => void install()}
                  disabled={working || busy || (!st.dataRoot && !root)}
                >
                  {tr("install")}
                </Button>
              </>
            ) : st.dataRoot && root && root !== st.dataRoot ? (
              <Button
                onClick={() =>
                  setConfirm({ action: "storage.move", root, target: root })
                }
                disabled={working}
              >
                {tr("move")}
              </Button>
            ) : null}
          </section>
          <Registries/>
          {state.data?.migration && (
            <>
              <Notice error>{tr("recoverHint")}</Notice>
              <Button
                onClick={() => setConfirm({ action: "storage.recover" })}
                disabled={working}
              >
                {tr("recover")}
              </Button>
            </>
          )}
        </>
      )}
      {picker && (
        <Modal title={tr("newFolder")} close={() => setPicker(false)}>
          <FolderPicker
            policy="data"
            hint={tr("dataHint")}
            newFolder
            defaultName="docker"
            onChoose={(v) => {
              setRoot(v);
              setPicker(false);
            }}
          />
        </Modal>
      )}
      {confirm && (
        <Confirmation
          a={confirm}
          name={root || tr("dataRoot")}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
function ContainerPage({id,view,controls,inventory,groups,offline}:{id:string;view:string;controls:LifecycleControls;inventory?:State;groups:ProjectGroup[];offline:boolean}) {
  const navigate=useNavigate();
  const identity=useRef<{project:Project;service:string;replica?:string}|null>(null);
  const live=inventory?.containers.find(c=>c.Id===id);
  const editing=useRef<Container|undefined>(undefined);
  useEffect(()=>{if(view==="configuration"&&live)editing.current=live},[live,view]);
  const container=live??(view==="configuration"?editing.current:undefined);
  const group=groups.find(group=>group.members.some(c=>c.Id===id))??
    (!live&&container?groups.find(g=>g.project?.name===container.Labels[composeProject]&&
      (!container.Labels[projectIDLabel]||container.Labels[projectIDLabel]===g.project?.projectId)):undefined);
  const project=group?.project;
  const managed=!!project&&!group?.blocked;
  useEffect(()=>{
    if(container) {
      const service=container.Labels[composeService];
      const replica=container.Labels["com.docker.compose.container-number"];
      const knownSingleReplica=project?.services?.some(s=>s.name===service&&s.replicas===1);
      identity.current=managed&&service&&!oneOff(container)&&(replica||knownSingleReplica)?{project,service,replica}:null;
      return;
    }
    const previous=identity.current;
    if(!previous||offline)return;
    const current=groups.find(g=>!g.blocked&&g.project?.name===previous.project.name&&g.project?.projectId===previous.project.projectId);
    const replacements=current?.members.filter(c=>!oneOff(c)&&c.Labels[composeService]===previous.service&&(!previous.replica||c.Labels["com.docker.compose.container-number"]===previous.replica));
    if(replacements?.length===1)navigate(`/containers/containers/${replacements[0].Id}/${view}`,{replace:true});
  },[container,groups,managed,navigate,offline,project,view]);
  const name=container?containerName(container):id.slice(0,12);
  const detail=useQuery({queryKey:["containers","inspect",id],queryFn:()=>api<any>("inspect?id="+encodeURIComponent(id)),enabled:!!live&&!offline,refetchInterval:5000});
  const logs=useQuery({queryKey:["containers","logs",id],queryFn:()=>api<{text:string}>("logs?id="+encodeURIComponent(id)),enabled:view==="logs"&&!!container&&!offline,refetchInterval:view==="logs"?4000:false});
  const stats=useQuery({queryKey:["containers","stats",id],queryFn:()=>api<any>("stats?id="+encodeURIComponent(id)),enabled:!offline&&["details","stats"].includes(view)&&container?.State==="running",refetchInterval:["details","stats"].includes(view)?3000:false});
  const [samples,setSamples]=useState<number[]>([]);
  const previous=useRef<{cpu:number;system:number}|null>(null);
  useEffect(()=>{
    const data=stats.data;if(!data)return;
    const cpu=data.cpu_stats?.cpu_usage?.total_usage??0,system=data.cpu_stats?.system_cpu_usage??0;
    const prev=previous.current;
    if(prev&&system>prev.system&&cpu>=prev.cpu){const value=(cpu-prev.cpu)/(system-prev.system)*(data.cpu_stats?.online_cpus||1)*100;setSamples(values=>[...values.slice(-39),value])}
    previous.current={cpu,system};
  },[stats.data]);
  const tabs=["details","logs","console",...(container&&managed&&!oneOff(container)&&!group?.orphanIDs.has(container.Id)?["configuration"]:[])];
  const active=tabs.includes(view)?view:"details";
  useEffect(()=>{if(view==="stats")navigate(`/containers/containers/${id}/details`,{replace:true})},[view,id,navigate]);
  const image=container?containerImage(container,inventory?.images):"—";
  const data=detail.data;
  const inspectedState=data?.State;
  const recentHealthCheck=inspectedState?.Health?.Log?.at(-1);
  const memory=stats.data?.memory_stats;
  const used=Math.max(0,(memory?.usage??0)-(memory?.stats?.inactive_file??0));
  const limit=memory?.limit??0;
  const cpu=samples.at(-1);
  const net=Object.values(stats.data?.networks??{}) as {rx_bytes:number;tx_bytes:number}[];
  const io=(stats.data?.blkio_stats?.io_service_bytes_recursive??[]) as {op:string;value:number}[];
  if(!container)return <div className="container-detail-page"><Link to="/containers/containers" className="container-back">← {tr("containers")}</Link>{!offline&&<Notice>{tr("inventory.containerMissing", { name })}</Notice>}</div>;
  return <div className="containers-module container-detail-page">
    <div className="page-heading detail"><div><Link to={group?projectRoute(group):"/containers/containers"} className="container-back">← {group?.name??tr("containers")}</Link><h1 className="container-detail-title">{name}</h1><p className="muted">{image}</p><ContainerState container={container}/></div>{live&&controls(group?.single?group:container)}</div>
    <div className="section-layout">
    <SectionNav label={name} value={active} items={tabs.map(tab=>({id:tab,title:tr(tab),to:`/containers/containers/${id}/${tab}`,icon:{details:mdiInformationOutline,logs:mdiTextBoxOutline,console:mdiConsoleLine,configuration:mdiCogOutline}[tab]}))}/>
    <div className="container-detail-body surface">
    {active==="details"&&(detail.isPending?<p>{tr(offline?"unavailable":"loading")}</p>:detail.error?<Notice error>{detail.error.message}</Notice>:data&&<>
      <dl className="container-facts">{[
        ["status",containerStateLabel(inspectedState?.Status??container.State)],
        ["inventory.health",healthLabel(inspectedState?.Health?.Status??container.HealthStatus)||tr("inventory.healthUnknown")],
        ...(typeof inspectedState?.ExitCode==="number"&&["exited","dead","restarting"].includes(inspectedState?.Status)?[["inventory.exitCode",new Intl.NumberFormat(locale()).format(inspectedState.ExitCode)]]:[]),
        ["containerID",id.slice(0,12)],["createdAt",new Date(data.Created).toLocaleString()],["restartCount",String(data.RestartCount??0)],["restartPolicy",data.HostConfig?.RestartPolicy?.Name||"—"]
      ].map(([key,value])=><div key={key}><dt>{tr(key)}</dt><dd>{value}</dd></div>)}</dl>
      {inspectedState?.OOMKilled&&!container.OOMKilled&&<Notice error>{tr("inventory.oom")}</Notice>}
      {data.State?.Error&&<Notice error>{data.State.Error}</Notice>}
      {recentHealthCheck?.Output&&<details className="container-health-output"><summary>{tr("inventory.healthOutput")}</summary><pre className="container-log">{recentHealthCheck.Output}</pre></details>}
    {(container?.State!=="running"?<p className="muted">{tr("statsStopped")}</p>:stats.error?<Notice error>{stats.error.message}</Notice>:!stats.data?<p>{tr("loading")}</p>:<>
      <div className="container-metrics"><section><h2>CPU</h2><strong>{cpu===undefined?"—":cpu.toFixed(1)+"%"}</strong><small>{tr("cpuHint")}</small><svg role="img" aria-label={tr("cpuChart")} viewBox="0 0 400 90"><path d="M0 89H400" stroke="var(--line)"/>{samples.length>1&&<polyline fill="none" stroke="var(--accent)" strokeWidth="2" points={samples.map((v,i)=>`${i*400/(samples.length-1)},${88-v/Math.max(100,...samples)*84}`).join(" ")}/>}</svg></section>
      <section><h2>{tr("memory")}</h2><strong>{memory?.usage===undefined?tr("unavailable"):bytes(used)}</strong>{limit>0?<><small>{tr("memoryLimit")} {bytes(limit)}</small><meter min={0} max={limit} value={used}/></>:<small>{tr("memoryUnavailable")}</small>}</section>
      <section><h2>{tr("networkTransfer")}</h2><strong>↓ {bytes(net.reduce((sum,n)=>sum+n.rx_bytes,0))}</strong><span>↑ {bytes(net.reduce((sum,n)=>sum+n.tx_bytes,0))}</span><small>{tr("totalSinceStart")}</small></section>
      <section><h2>{tr("diskTransfer")}</h2><strong>↓ {bytes(io.filter(i=>i.op.toLowerCase()==="read").reduce((s,i)=>s+i.value,0))}</strong><span>↑ {bytes(io.filter(i=>i.op.toLowerCase()==="write").reduce((s,i)=>s+i.value,0))}</span><small>{tr("readWriteTotals")}</small></section></div>
    </>)}
      <h2>{tr("ports")}</h2><div className="container-connections">{Object.entries(data.NetworkSettings?.Ports??{}).map(([port,bindings])=><div className="container-connection" key={port}><strong>{port}</strong><span>←</span><span>{(bindings as {HostIp:string;HostPort:string}[]|null)?.map(b=>b.HostIp+":"+b.HostPort).join(", ")||tr("unmapped")}</span></div>)}</div>
      <h2>{tr("networks")}</h2><div className="container-connections">{Object.entries(data.NetworkSettings?.Networks??{}).map(([network,info])=><div className="container-connection" key={network}><Icon path={mdiDocker}/><strong>{network}</strong><span>{(info as {IPAddress:string}).IPAddress||"—"}</span></div>)}</div>
      <h2>{tr("volumesTitle")}</h2><div className="container-connections">{(data.Mounts??[]).map((m:any)=><div className="container-connection" key={m.Destination}><Icon path={mdiFolderOutline}/><span>{m.Type==="bind"?m.Source:tr("dockerVolume")}</span><span>→</span><strong>{m.Destination}</strong><small>{tr(m.RW?"readWrite":"readOnly")}</small></div>)}</div>
      {!offline&&container.Ports.filter(p=>p.Type==="tcp"&&String(p.PublicPort)===container.Labels["com.panasms.web-port"]).map(p=><a key={p.PublicPort} className="button" href={`http://${location.hostname}:${p.PublicPort}/`} target="_blank" rel="noopener noreferrer">{tr("open")}</a>)}
    </>)}
    {active==="logs"&&(logs.error?<Notice error>{logs.error.message}</Notice>:<pre className="container-log" tabIndex={0}>{logs.data?.text||tr(offline?"unavailable":logs.isPending?"loading":"noLogs")}</pre>)}
    {active==="console"&&(offline?<p>{tr("unavailable")}</p>:<Console key={id} id={id} running={container.State==="running"}/>)}
    {active==="configuration"&&managed&&<>
      {offline&&<Notice error>{tr("inventory.unavailable")}</Notice>}
      {!live&&<Notice>{tr("inventory.containerMissing",{name})}</Notice>}
      <ContainerConfiguration key={id} container={container} offline={offline}/>
    </>}
    </div>
    </div>

  </div>;
}
function ContainerConfiguration({container,offline}:{container:Container;offline:boolean}) {
  const project=container.Labels["com.docker.compose.project"];
  const service=container.Labels["com.docker.compose.service"];
  type SavedForm={compose:string;source:string;workspace:boolean;pending:boolean;previous:boolean;revision:string};
  type Review={body:Action;token:string;projectId?:string;containerIds?:string[];services:{name:string;change:string}[]};
  const formKey=["containers","project-form",project];
  const load=()=>api<SavedForm>("project?id="+encodeURIComponent(project));
  const saved=useQuery({queryKey:formKey,queryFn:load,staleTime:Infinity,gcTime:0});
  const [review,setReview]=useState<Review>();
  const [attempt,setAttempt]=useState<{id:string;accepted:boolean}>();
  const retry=useRef("");
  const job=useQuery({
    queryKey:["containers","save",attempt?.id],
    queryFn:async()=>{
      const record=await api<Job>("jobs?id="+encodeURIComponent(attempt!.id));
      if(record.id!==attempt!.id||record.target!==project||record.action!=="project.save")throw Error(tr("composeJobGone"));
      return record;
    },
    enabled:!!attempt,networkMode:"always",retry:false,gcTime:0,
    refetchInterval:query=>errorStatus(query.state.error)===404?false:1500
  });
  const [draft,setDraft]=useState<Action|null>(null);
  const baseline=useRef<string|null>(null);
  const acceptDraft=(value:Action|null)=>{if(value&&baseline.current===null)baseline.current=JSON.stringify(value);setDraft(value);setReview(undefined);retry.current=""};
  const dirty=baseline.current!==null&&JSON.stringify(draft)!==baseline.current;
  const blocker=useBlocker(dirty);
  useEffect(()=>{
    if(!dirty)return;
    const handler=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=""};
    window.addEventListener("beforeunload",handler);return()=>window.removeEventListener("beforeunload",handler);
  },[dirty]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const jobs=useJobs();
  const q=useQueryClient();
  const result=job.data;
  useEffect(()=>{
    if(!attempt||!result||job.isError||!["succeeded","failed","cancelled","interrupted"].includes(result.status))return;
    const succeeded=result.status==="succeeded";
    if(succeeded)baseline.current=JSON.stringify(draft);
    else setError(result.error||tr("failed"));
    setBusy(true);
    setAttempt(undefined);
    retry.current="";
    setReview(undefined);
    void load().then(current=>{
      if(current.source===review?.body.compose&&!current.workspace)q.setQueryData(formKey,current);
      else if(succeeded)setError(tr("server.projectChanged"));
    }).catch(e=>setError(e.message)).finally(()=>setBusy(false));
    void q.invalidateQueries({queryKey:stateKey});
    void q.invalidateQueries({queryKey:jobsKey});
    void q.invalidateQueries({queryKey:["containers","editor",project],refetchType:"none"});
  },[attempt,result,job.isError]);
  if(saved.isPending)return <p>{tr("loading")}</p>;
  if(saved.error)return <Notice error>{saved.error.message}</Notice>;
  if(saved.data?.workspace)return <Link className="button" to={`/containers/projects/${project}/edit`}>{tr("edit")}</Link>;
  let composeDocument: any;
  try { composeDocument = JSON.parse(saved.data!.compose); }
  catch { return <Notice error>{tr("configurationUnavailable")}</Notice>; }
  const config=composeDocument?.services?.[service];
  if(!config)return <Notice error>{tr("configurationUnavailable")}</Notice>;
  const initial:EditorSeed={
    image:config.image||container.Image,
    ports:(config.ports??[]).map((p:any)=>({host:p.host_ip||"0.0.0.0",container:Number(p.target),published:Number(p.published),protocol:p.protocol||"tcp"})),
    environment:config.environment??{},
    mounts:(config.volumes??[]).map((m:any)=>({source:m.source??"",target:m.target,readOnly:!!m.read_only})),
    cpuPercent:Math.round(Number(config.cpus||0)*100),memoryMiB:Number(config.mem_limit||0)/1048576,
    webPort:Number(config.labels?.["com.panasms.web-port"])||0,
    network:composeDocument.networks?.["panasms-"+service]?.name??composeDocument.networks?.shared?.name??""
  };
  async function check(){
    if(!draft||busy)return;
    setBusy(true);setError("");
    try {
      const next=JSON.parse(saved.data!.compose),s=next.services[service];
      s.ports=(draft.ports as PortDraft[]).map(p=>({target:p.container,published:String(p.published),protocol:p.protocol,host_ip:p.host}));
      s.environment=draft.environment;
      if(draft.cpuPercent!==initial.cpuPercent){if(draft.cpuPercent)s.cpus=Number(draft.cpuPercent)/100;else delete s.cpus}
      if(draft.memoryMiB!==initial.memoryMiB){if(draft.memoryMiB)s.mem_limit=Number(draft.memoryMiB)*1048576;else delete s.mem_limit}
      const edited=draft.mounts as MountDraft[];
      s.volumes=edited.map(m=>({...config.volumes?.find((v:any)=>v.target===m.target),type:m.source.startsWith("/")?"bind":"volume",source:m.source,target:m.target,read_only:m.readOnly}));
      next.volumes??={};
      for(const m of edited)if(!m.source.startsWith("/"))next.volumes[m.source]??={name:m.source};
      s.labels={...s.labels};delete s.labels["com.panasms.web-port"];if(draft.webPort)s.labels["com.panasms.web-port"]=String(draft.webPort);
      if(draft.network!==initial.network) {
        if(Array.isArray(s.networks))s.networks=Object.fromEntries(s.networks.map((key:string)=>[key,{}]));
        if(s.networks) {delete s.networks.shared;delete s.networks["panasms-"+service];delete s.networks.default;}
        if(next.networks){delete next.networks.shared;delete next.networks["panasms-"+service];}
        if(draft.network) {const key="panasms-"+service;s.networks={...s.networks,[key]:{}};next.networks={...next.networks,[key]:{external:true,name:draft.network}}}
        if(!s.networks||!Object.keys(s.networks).length){s.networks={default:{}};next.networks={...next.networks,default:{}}}
      }
      const body={action:"project.save",target:project,displayName:project,compose:JSON.stringify(next).replaceAll("$",()=>"$$"),revision:saved.data!.revision};
      const plan=await api<Omit<Review,"body">>("project/check",body);
      setReview({...plan,body});
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  async function save(){
    if(!review||busy||attempt)return;
    const id=retry.current||operationID();
    retry.current=id;
    setBusy(true);setError("");
    try{
      const answer=await api<Job>("action",{...review.body,plan:review.token,id});
      setAttempt({id,accepted:answer.id===id});
      void q.invalidateQueries({queryKey:jobsKey});
    }catch(e){
      const status=errorStatus(e);
      if(typeof status==="number"&&status>=400&&status<500&&status!==408){
        setError((e as Error).message);
        retry.current="";setReview(undefined);
      }else setAttempt({id,accepted:false});
    }finally{setBusy(false)}
  }
  const gone=job.isError&&errorStatus(job.error)===404;
  return <div className="containers-form container-config-form">
    <p className="muted">{tr("configureHint")}</p>
    {saved.data.pending&&<Notice error>{tr("pendingLaunch")}</Notice>}
    {saved.data.previous&&<Link to={`/containers/projects/${project}/edit`}>{tr("reviewPrevious")}</Link>}
    <fieldset className="container-form-fields" disabled={busy||!!attempt}>
      <LockedImageEditor initial={initial} onChange={acceptDraft}/>
    </fieldset>
    {review&&<section className="compose-plan">
      <h3>{tr("composePlan")}</h3>
      {review.services.map(item=><p key={item.name}>{item.name} · {tr("plan."+item.change)}</p>)}
      <BackupImpact plan={review}/>
    </section>}
    {error&&<Notice error>{error}</Notice>}
    {attempt&&<p role="status">{tr(gone?"composeJobGone":job.isError?"composeUnknown":result?.status==="running"?"composeRunning":"composeChecking")}</p>}
    {attempt&&gone&&<Button onClick={()=>{
      if(attempt.accepted)void job.refetch();
      else setAttempt(undefined);
    }}>{tr(attempt.accepted?"checkSave":"retry")}</Button>}
    {blocker.state==="blocked"&&<Modal compact title={tr("discardTitle")} close={()=>blocker.reset()} footer={<><Button onClick={()=>blocker.reset()}>{tr("cancel")}</Button><Button onClick={()=>blocker.proceed()}>{tr("discard")}</Button></>}><p>{tr("discardHint")}</p></Modal>}
    {!attempt&&<Button className="primary" disabled={offline||!draft||busy||jobs.data?.some(j=>j.status==="running"||j.status==="queued")} onClick={()=>void (review?save():check())}>{tr(busy?"submitting":review?"apply":"composeCheck")}</Button>}
  </div>;
}

const composeProject = "com.docker.compose.project";
const composeService = "com.docker.compose.service";
const projectIDLabel = "com.panasms.project-id";
const oneOff = (c: Container) => c.Labels["com.docker.compose.oneoff"]?.toLowerCase() === "true";
const restored = (c: Container) => c.Labels["com.panasms.restored"]?.toLowerCase() === "true" ||
  (!c.Labels[projectIDLabel] && /^\/?restored-.+-[a-f0-9]{8}$/i.test(c.Names[0]??""));
const containerName = (c: Container) => c.Names[0]?.replace(/^\//, "") || c.Id.slice(0, 12);
function containerImage(c: Container, images?: State["images"]) {
  const image = images?.find(item => item.Id === c.Image || item.Id.replace(/^sha256:/, "") === c.Image);
  return image?.RepoTags?.filter(tag => tag !== "<none>:<none>").join(", ") ||
    (c.Image.startsWith("sha256:") ? c.Image.slice(7, 19) : c.Image);
}
type ProjectGroup = {
  name: string;
  project?: Project;
  members: Container[];
  missing: { name: string; replicas: number }[];
  orphanIDs: Set<string>;
  extra: boolean;
  blocked: boolean;
  single: boolean;
  running: number;
  total: number;
};
type LifecycleControls = (target: Container | ProjectGroup) => ReactNode;

function projectInventory(state?: State) {
  const projects = new Map((state?.projects ?? []).map(project => [project.name, project]));
  const membersByName = new Map<string, Container[]>();
  const standalone: Container[] = [];
  for (const container of state?.containers ?? []) {
    const name = container.Labels[composeProject];
    if (!name || restored(container)) {
      standalone.push(container);
      continue;
    }
    const members = membersByName.get(name);
    if (members) members.push(container);
    else membersByName.set(name, [container]);
  }
  const groups: ProjectGroup[] = [];
  for (const name of [...new Set([...projects.keys(), ...membersByName.keys()])].sort()) {
    const project = projects.get(name);
    const observed = membersByName.get(name) ?? [];
    if (!project) {
      groups.push(projectGroup(name, observed));
      continue;
    }
    const incompatible = observed.some(c => c.Labels[projectIDLabel] && c.Labels[projectIDLabel] !== project.projectId);
    const members = incompatible ? observed.filter(c => c.Labels[projectIDLabel] && c.Labels[projectIDLabel] === project.projectId) : observed;
    groups.push(projectGroup(name, members, project, incompatible));
    if (incompatible) groups.push(projectGroup(name, observed.filter(c => !members.includes(c))));
  }
  return { groups, standalone };
}
function projectGroup(name: string, members: Container[], project?: Project, incompatible = false): ProjectGroup {
  const services = project?.services;
  const regular = members.filter(c => !oneOff(c));
  const orphanIDs = new Set(regular
    .filter(c => services && !services.some(service => service.name === c.Labels[composeService]))
    .map(c => c.Id));
  const missing: ProjectGroup["missing"] = [];
  let running = 0;
  let total = 0;
  let extra = false;
  if (services) {
    for (const service of services) {
      const observed = regular.filter(c => c.Labels[composeService] === service.name);
      const absent = service.replicas - observed.length;
      if (absent > 0) missing.push({ name: service.name, replicas: absent });
      if (absent < 0) extra = true;
      running += Math.min(service.replicas, observed.filter(c => c.State === "running").length);
      total += service.replicas;
    }
  } else {
    running = regular.filter(c => c.State === "running").length;
    total = regular.length;
  }
  const blocked = incompatible || !!project?.problem;
  const single = !!services && services.length === 1 && total === 1 && members.length === 1 &&
    !missing.length && !orphanIDs.size && !blocked;
  return { name, project, members, missing, orphanIDs, extra, blocked, single, running, total };
}
function projectRoute(group: ProjectGroup) {
  const path = "/containers/projects/" + encodeURIComponent(group.name);
  return group.project ? path : path + "?external=1";
}

function containerStateLabel(state: string) {
  return ["running", "exited", "created", "paused", "restarting"].includes(state) ? tr(state) :
    tr(["dead", "removing"].includes(state) ? "inventory." + state : "inventory.stateUnknown");
}
function healthLabel(health?: string) {
  return health && ["healthy", "unhealthy", "starting"].includes(health) ? tr("inventory." + health) : "";
}
function ContainerState({container}: {container: Container}) {
  const { State: state, HealthStatus: health, ExitCode: exitCode, OOMKilled: oom } = container;
  const stateIcon = state === "running" ? mdiPlay :
    state === "paused" ? mdiPause :
    state === "restarting" ? mdiRestart :
    state === "dead" ? mdiAlertCircleOutline : mdiStop;
  return <div className="container-inventory-state">
    <span className="container-row-state"><Icon path={stateIcon} size={18}/>{containerStateLabel(state)}</span>
    {healthLabel(health) && <span className={"container-row-state health-" + health}><Icon path={health === "healthy" ? mdiCheckCircleOutline : health === "starting" ? mdiInformationOutline : mdiAlertCircleOutline} size={18}/>{healthLabel(health)}</span>}
    {oom && <span className="container-row-state health-unhealthy"><Icon path={mdiAlertCircleOutline} size={18}/>{tr("inventory.oom")}</span>}
    {exitCode !== undefined && ["exited", "dead", "restarting"].includes(state) && <span className="muted">{tr("inventory.exit", { code: new Intl.NumberFormat(locale()).format(exitCode) })}</span>}
  </div>;
}
function lifecycleState(target: Container | ProjectGroup) {
  if ("Id" in target) {
    const state = target.State;
    return {
      start: state === "created" || state === "exited",
      stop: state === "running" || state === "restarting",
      restart: state === "running",
      remove: ["created", "exited", "dead"].includes(state),
    };
  }
  const members = target.members.filter(c => !oneOff(c) && !target.orphanIDs.has(c.Id));
  const running = members.some(c => c.State === "running");
  const restarting = members.some(c => c.State === "restarting");
  const waiting = members.some(c => ["paused", "removing"].includes(c.State));
  const dead = members.some(c => c.State === "dead");
  const needsStart = target.project?.pending || target.missing.length > 0 || (!target.project?.services && !members.length) ||
    members.some(c => ["created", "exited"].includes(c.State));
  return {
    start: !waiting && !restarting && !dead && needsStart,
    stop: !waiting && (running || restarting),
    restart: !waiting && !restarting && !dead && running && !target.project?.pending,
    remove: !target.members.some(c => ["paused", "removing", "restarting"].includes(c.State)),
  };
}
function Page() {
  const state = useStateData();
  const jobs = useJobs();
  const q = useQueryClient();
  const navigate = useNavigate();
  const loc = useLocation();
  const requestedTab = loc.pathname.split("/")[2];
  const tab = !requestedTab || requestedTab === "apps" ? "containers" : requestedTab;
  useEffect(() => {
    if (!requestedTab || requestedTab === "apps") navigate("/containers/containers", { replace: true });
  }, [requestedTab, navigate]);
  const [create, setCreate] = useState<{ kind: string; name?: string; seed?: Action; retryId?: string } | null>(
    null,
  );
  // The last "create from image" request accepted in this view. If its job fails later
  // (the dialog is closed by then), the failure and the entered values stay reachable here.
  const [accepted, setAccepted] = useState<CreateDraft | null>(null);
  const acceptedJob = accepted && jobs.data?.find((j) => j.id === accepted.id);
  useEffect(() => {
    if (acceptedJob?.status === "succeeded") setAccepted(null);
  }, [acceptedJob?.status]);
  const [confirm, setConfirm] = useState<{ a: Action; name: string } | null>(
    null,
  );
  const [inspect, setInspect] = useState<{
    id: string;
    name: string;
    mode: string;
  } | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const [requestPending, setRequestPending] = useState(false);
  const working = requestPending || jobs.data?.some((j) => j.status === "running" || j.status === "queued");
  const st = state.data?.engine;
  const online = !!st?.reachable && !state.error;
  const ready = online && !!st?.compatible && !state.data?.migration && !working;
  const [snapshot, setSnapshot] = useState<{ data: State; updatedAt: number }>();
  const current = state.data;
  const currentTimestamp = state.dataUpdatedAt;
  useEffect(() => {
    if (online && current) setSnapshot({ data: current, updatedAt: currentTimestamp });
  }, [online, current, currentTimestamp]);
  const inventoryObserved = online || !!snapshot || !!st?.reachable;
  const inventory = online ? current : snapshot?.data ?? current;
  const { groups, standalone } = useMemo(() => projectInventory(inventory), [inventory]);
  const detailID = loc.pathname.split("/")[3];
  const containerDetail = tab === "containers" && !!detailID;
  async function run(a: Action, name: string) {
    if (submitting.current || (a.action !== "engine.start" && !ready)) return;
    if (
      a.action.endsWith(".remove") ||
      a.action.endsWith(".stop") ||
      a.action.endsWith(".restart")
    ) {
      setConfirm({ a, name });
      return;
    }
    submitting.current = true;
    setRequestPending(true);
    setError("");
    try {
      const id=operationID();
      await api("action", { ...a, displayName: name, id });
      if(a.action==="project.start" && inventory?.projects.some(p=>p.name===a.target&&p.editor==="compose")){
        navigate("/containers/projects/"+encodeURIComponent(a.target!)+"/edit?job="+encodeURIComponent(id))
      }
      await q.invalidateQueries({ queryKey: jobsKey });
      toast(tr("accepted"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      setRequestPending(false);
    }
  }
  const controls: LifecycleControls = (target) => {
    const isContainer = "Id" in target;
    const type = isContainer ? "container" : "project";
    const id = isContainer ? target.Id : target.name;
    const name = isContainer ? containerName(target) : target.name;
    const available = lifecycleState(target);
    const startLabel = !isContainer && (target.project?.pending ? "project.retry" : inventoryObserved && target.missing.length ? "project.repair" : "");
    const blockedState = isContainer ? ["paused", "removing"].includes(target.State) :
      target.members.some(c => ["paused", "removing", "dead"].includes(c.State));
    return <div className="container-lifecycle">
      <div className="containers-actions">
        {([
        ["start", mdiPlay],
        ["stop", mdiStop],
        ["restart", mdiRestart],
        ["remove", mdiDeleteOutline],
        ] as const).map(([a, icon]) => {
          const action = `${type}.${a}`;
          const request: Action = { action, target: id };
          if (!isContainer && target.project?.revision) request.revision = target.project.revision;
          const disabled = !ready || !available[a] || (!isContainer && target.blocked);
          if (a === "start" && startLabel) {
            return <Button key={a} className="container-project-repair" disabled={disabled} onClick={() => void run(request, name)}>
              <Icon path={icon}/>{tr(startLabel, { name })}
            </Button>;
          }
          return <ActionIcon key={a} icon={icon} shortLabel={tr(a)} label={isContainer ? `${tr(a)} · ${name}` : tr(action, { name })}
            disabled={disabled} onClick={() => void run(request, name)}/>;
        })}
      </div>
      {blockedState && <span className="muted">{tr("inventory.lifecycleBlocked")}</span>}
    </div>;
  };
  const containerRow = (c: Container, group?: ProjectGroup, compact = false) => {
    const name = containerName(c);
    const service = c.Labels[composeService];
    return <tr key={c.Id}>
      <th scope="row">
        {compact && group && <Link className="container-row-name" to={projectRoute(group)}><Icon path={mdiCodeBraces} size={20}/>{tr("project.named", { name: group.name })}</Link>}
        <Link className="container-row-name" to={`/containers/containers/${c.Id}/details`} title={c.Id.slice(0, 12)}><Icon path={mdiDocker} size={20}/>{name}</Link>
        <div className="container-row-context muted">
          {group && service && <span>{tr("inventory.service", { name: service })}</span>}
          {group?.orphanIDs.has(c.Id) && <span className="container-inventory-warning">{tr("inventory.orphan")}</span>}
          {group && oneOff(c) && <span>{tr("inventory.oneOff")}</span>}
          {restored(c) && <span>{tr("inventory.restored")}</span>}
        </div>
      </th>
      <td aria-label={tr("image")} title={c.Image}>{containerImage(c, inventory?.images)}</td>
      <td aria-label={tr("status")}><ContainerState container={c}/>{compact && group?.project?.pending && <p className="container-inventory-warning">{tr("pendingLaunch")}</p>}</td>
      <td className="container-row-actions">{compact && group ? controls(group) : !group?.single && controls(c)}</td>
    </tr>;
  };
  const projectCard = (group: ProjectGroup, showMembers: boolean) => {
    const { name, project, members, missing, blocked } = group;
    const route = projectRoute(group);
    const format = new Intl.NumberFormat(locale());
    return <section className="container-project-group" key={route} aria-label={project ? tr("project.named", { name }) : tr("project.externalNamed", { name })}>
      <header className="container-project-bar">
        <div className="container-project-title">
          <Icon path={mdiCodeBraces} size={20}/>
          {detailID ? <h2>{name}</h2> : <Link to={route}>{name}</Link>}
          <span className="muted">{tr(project ? "owned" : "external")}</span>
          {inventoryObserved && <span className="muted">{tr("composeCount", { running: format.format(group.running), count: format.format(group.total) })}</span>}
        </div>
        <div className="containers-actions">
          {online && members.filter(c => c.State === "running").flatMap(c => c.Ports.filter(p => p.Type === "tcp" && p.PublicPort && String(p.PublicPort) === c.Labels["com.panasms.web-port"]).slice(0, 1).map(p => <a key={c.Id} className="button icon-only" data-action-label={tr("open")} data-tooltip={tr("open") + " · " + containerName(c)} aria-label={tr("open") + " · " + containerName(c)} href={`http://${location.hostname}:${p.PublicPort}/`} rel="noopener noreferrer" target="_blank"><Icon path={mdiOpenInNew}/></a>))}
          {project && <ActionIcon icon={mdiCodeBraces} label={`${tr("edit")} · ${name}`} shortLabel={tr("edit")} disabled={!online} onClick={() => navigate(route + "/edit")}/>}
          {project && controls(group)}
        </div>
      </header>
      {blocked && <p className="container-inventory-warning">{tr("project.blocked")}</p>}
      {project?.pending && <p className="container-inventory-warning">{tr("pendingLaunch")}</p>}
      {inventoryObserved && project && missing.length > 0 && <p className="container-inventory-warning">{tr(members.some(c => !oneOff(c) && !group.orphanIDs.has(c.Id)) ? "project.partial" : "project.missing")}</p>}
      {group.extra && <p className="container-inventory-warning">{tr("project.extra")}</p>}
      {inventoryObserved && !showMembers && missing.length > 0 && <ul className="container-project-missing">{missing.map(service =>
        <li key={service.name}>{tr("project.missingService", { name: service.name, count: format.format(service.replicas) })}</li>
      )}</ul>}
      {inventoryObserved && showMembers && (members.length > 0 || missing.length > 0) &&
        <div className="container-project-members containers-table-wrap"><table aria-label={name}><tbody>
          {members.map(c => containerRow(c, group))}
          {missing.map(service => <tr key={service.name}><th scope="row">{service.name}</th><td colSpan={3} className="container-inventory-warning">
            {tr("project.missingReplicas", { count: format.format(service.replicas) })}
          </td></tr>)}
        </tbody></table></div>}
      {inventoryObserved && showMembers && !members.length && !missing.length && <p>{tr("project.noMembers")}</p>}
      {!project && showMembers && <p className="muted">{tr("externalHint")}</p>}
    </section>;
  };
  const selectedProject = detailID && (new URLSearchParams(loc.search).has("external")
    ? groups.find(group => group.name === detailID && !group.project)
    : groups.find(group => group.name === detailID && group.project) ?? groups.find(group => group.name === detailID));
  return (
    <div className="containers-module">
      {!containerDetail && <div className="page-heading">
        <div>
          <h1>{tr("title")}</h1>
          <p className="muted">{tr("preview")}</p>
        </div>
        <div className="containers-actions">
          <ActionIcon
            icon={mdiRefresh}
            label={tr("refresh")}
            onClick={() => {
              void q.invalidateQueries({ queryKey: ["containers"] });
            }}
          />
          <Link
            className="button icon-only"
            data-tooltip={tr("settings")}
            aria-label={tr("settings")}
            to="/settings/containers/general"
          >
            <Icon path={mdiCogOutline} />
          </Link>
          {tab==="projects"&&!detailID&&<ActionIcon icon={mdiPlus} label={tr("composeNew")} disabled={!ready} onClick={()=>navigate("/containers/projects/create/new")}/>}
          {tab === "containers" && !detailID && (
            <>
              <ActionIcon
                icon={mdiPlus}
                label={tr("addImage")}
                disabled={!ready}
                onClick={() => setCreate({ kind: "image" })}
              />

            </>
          )}
          {["networks", "volumes", "images"].includes(tab) && (
            <ActionIcon
              icon={tab === "images" ? mdiDownload : mdiPlus}
              label={tr(tab === "images" ? "pull" : "create")}
              disabled={!ready}
              onClick={() =>
                setCreate({
                  kind: tab === "images" ? "pull" : tab.slice(0, -1),
                })
              }
            />
          )}
        </div>
      </div>}
      {error && <Notice error>{error}</Notice>}
      {accepted && acceptedJob?.status === "failed" && (
        <Notice error>
          <span className="containers-create-failed">
            <span><strong>{tr("createFailed", { name: accepted.name })}</strong> {acceptedJob.error}</span>
            <span className="containers-actions">
              <Button disabled={!ready} onClick={() => { setCreate({ kind: "image", seed: { ...accepted.action, target: accepted.name }, retryId: accepted.id }); setAccepted(null); }}>{tr("reopenForm")}</Button>
              <Button onClick={() => setAccepted(null)}>{tr("dismiss")}</Button>
            </span>
          </span>
        </Notice>
      )}
      {!online && !state.isPending && <Notice error>
        <div className="container-inventory-notice">
          <div>
            <p>{inventoryObserved ? tr("lastKnown") : tr("inventory.unavailable")}</p>
            {inventoryObserved && (snapshot?.updatedAt || currentTimestamp) > 0 && <p>{tr("inventory.lastUpdated", {
              time: new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "medium" }).format(snapshot?.updatedAt || currentTimestamp),
            })}</p>}
            {state.error && <p>{state.error.message}</p>}
          </div>
          <Button onClick={() => void state.refetch()} disabled={state.isFetching}>{tr("retry")}</Button>
        </div>
      </Notice>}
      {st && !st.compatible && (
        <div className="containers-engine">
          <Icon path={mdiAlertCircleOutline} />
          <div>
            <strong>{tr("unavailable")}</strong>
            <p>{problem(st)}</p>
          </div>
          <Link className="button" to="/settings/containers/general">
            {tr("settings")}
          </Link>
          {st.canStart && (
            <ActionIcon
              icon={mdiPlay}
              label={tr("engineStart")}
              onClick={() => void run({ action: "engine.start" }, "Docker")}
              disabled={working}
            />
          )}
        </div>
      )}
      {state.data?.migration && (
        <Notice error>
          <Link to="/settings/containers/general">{tr("recoverHint")}</Link>
        </Notice>
      )}
      {online && working && <Notice>{tr("inventory.working")}</Notice>}
      <Tabs.Root value={tab} onValueChange={(value) => navigate("/containers/" + value)} activationMode="manual" orientation="vertical" className={containerDetail ? "container-inventory-detail" : "section-layout settings-page"}>
        {!containerDetail && <SectionNav
          label={tr("title")}
          value={tab}
          onChange={(value) => navigate("/containers/" + value)}
          items={[
            { id: "containers", title: tr("containers"), icon: mdiDocker },
            { id:"projects",title:tr("projects"),icon:mdiCodeBraces },
            { id: "images", title: tr("images"), icon: mdiLayersOutline },
            { id: "networks", title: tr("networks"), icon: mdiLan },
            { id: "volumes", title: tr("volumes"), icon: mdiDatabaseOutline },
            { id: "tasks", title: tr("tasks"), icon: mdiFormatListChecks },
          ]}
        />}
        <Tabs.Content key={tab} value={tab} className="settings-content">
          {state.isPending ? (
            <p role="status">{tr("loading")}</p>
          ) : tab === "containers" && detailID ? (
            <ContainerPage key={detailID} id={detailID} view={loc.pathname.split("/")[4] || "details"} controls={controls} inventory={inventory} groups={groups} offline={!online}/>
          ) : tab==="projects" ? (
            loc.pathname.endsWith("/edit") || loc.pathname.endsWith("/create/new") ?
            <ComposeEditor images={[...new Set(inventory?.images.flatMap(i=>i.RepoTags??[]) ?? [])].sort()} key={loc.pathname} name={loc.pathname.endsWith("/edit")?detailID:undefined} ready={ready && !(selectedProject && selectedProject.blocked)}/> :
            <div className="container-collection container-inventory">
              {detailID ? <>
                <Link to="/containers/projects">← {tr("projects")}</Link>
                {selectedProject ? projectCard(selectedProject, true) : online && <Notice>{tr("project.notFound", { name: detailID })}</Notice>}
              </> : groups.length ? groups.map(group => projectCard(group, false)) : online && <p>{tr("empty")}</p>}
            </div>
          ) : tab === "tasks" ? (
            <Tasks />
          ) : tab === "containers" ? (
            <div className="container-collection container-inventory">
              {groups.map(group => group.single
                ? <div className="containers-table-wrap" key={projectRoute(group)}><table aria-label={group.name}><tbody>{containerRow(group.members[0], group, true)}</tbody></table></div>
                : projectCard(group, true))}
              {standalone.length > 0 && <div className="containers-table-wrap"><table aria-label={tr("containers")}><tbody>{standalone.map(c => containerRow(c))}</tbody></table></div>}
              {online && !groups.length && !standalone.length && <p>{tr("empty")}</p>}
            </div>
          ) : (
            <div className="containers-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{tr("name")}</th>
                    <th>{tr(tab === "images" ? "size" : "driver")}</th>
                    {tab === "images" && <th>{tr("platform.column")}</th>}
                    <th>{tr("actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(tab === "images"
                    ? inventory?.images.map((i) => ({
                        id: i.Id,
                        name: i.RepoTags?.join(", ") || i.Id.slice(0, 19),
                        detail: bytes(i.Size),
                        platformCheck: i.platformCheck,
                      }))
                    : tab === "networks"
                      ? inventory?.networks.map((i) => ({
                          id: i.Id,
                          name: i.Name,
                          detail: i.Driver,
                          platformCheck: undefined as PlatformCheck | undefined,
                        }))
                      : inventory?.volumes.map((i) => ({
                          id: i.Name,
                          name: i.Name,
                          detail: i.Driver,
                          platformCheck: undefined as PlatformCheck | undefined,
                        }))
                  )?.map((i) => (
                    <tr key={i.id} className={"platformCheck" in i && i.platformCheck?.status === "incompatible" ? "image-incompatible" : undefined}>
                      <td>{i.name}</td>
                      <td>{i.detail}</td>
                      {tab === "images" && <td><PlatformStatus check={"platformCheck" in i ? i.platformCheck : undefined} /></td>}
                      <td>
                        <ActionIcon
                          icon={mdiDeleteOutline}
                          label={`${tr("remove")} · ${i.name}`}
                          disabled={
                            !ready ||
                            (tab === "networks" &&
                              ["bridge", "host", "none"].includes(i.name))
                          }
                          onClick={() =>
                            void run(
                              {
                                action: tab.slice(0, -1) + ".remove",
                                target: i.id,
                              },
                              i.name,
                            )
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Tabs.Content>
      </Tabs.Root>
      {create && <Create {...create} onAccepted={setAccepted} onClose={() => setCreate(null)} />}{" "}
      {confirm && (
        <Confirmation {...confirm} disabled={!ready} onClose={() => setConfirm(null)} />
      )}{" "}
      {inspect && <Inspector {...inspect} onClose={() => setInspect(null)} />}
    </div>
  );
}
function ModulePage() {
  if (!Tabs?.Root || !FolderPicker) return <Notice error>{tr("coreUpdateRequired")}</Notice>;
  return <Page/>;
}

function ShortcutSettings({value,onChange}:{value:Record<string,string>;onChange:(v:Record<string,string>)=>void}){
  const state=useStateData();
  if(state.error)return <Notice error>{state.error.message}</Notice>;
  if(!state.data)return <p>{tr("loading")}</p>;
  return <label className="field">{tr("shortcut")}<select value={value.id??""} onChange={event=>onChange({id:event.target.value})}>
    <option value="">{tr("containers")}</option>
    {state.data.containers.map(item=><option key={item.Id} value={item.Id}>{item.Names[0]?.replace(/^\//,"")||item.Id.slice(0,12)}</option>)}
  </select><small>{tr("shortcutHint")}</small></label>
}
function ContainerShortcut({config,editing}:{config?:Record<string,string>;editing?:boolean}){
  const state=useStateData();
  const item=state.data?.containers.find(c=>c.Id===config?.id);
  const name=item?.Names[0]?.replace(/^\//,"")||(config?.id?tr(state.isPending?"loading":"unavailable"):tr("containers"));
  const body=<><span className="desktop-app-icon"><Icon path={mdiDocker} size={30}/></span><span>{name}</span></>;
  return <Link className="shortcut-link container-shortcut" onClick={e=>editing&&e.preventDefault()} to={item?`/containers/containers/${item.Id}/details`:"/containers/containers"}>{body}</Link>
}
const moduleDefinition = {
  id: "containers",
  title: tr("title"),
  path: "/containers",
  routes: ["apps", "containers", "containers/:id/:view", "containers/:id", "projects", "projects/create/new", "projects/:id", "projects/:id/edit", "images", "networks", "volumes", "tasks"],
  icon: mdiDocker,
  component: ModulePage,
  widgets:{"containers:shortcut":{title:tr("shortcut"),module:tr("title"),href:"/containers",width:1,height:1,bare:true,component:ContainerShortcut,configure:ShortcutSettings,icon:mdiDocker}},
  backgroundIndicator: Background,
  tasks: TaskContribution,
  taskHistory: {
    queryKey: jobsKey,
    status: async () => ({ canClear: (await api<Job[]>("jobs")).some(job => ["succeeded", "failed", "cancelled", "interrupted"].includes(job.status)) }),
    clear: () => api("jobs/clear", {}),
  },
  settings: [
    {
      id: "containers",
      administratorOnly: true,
      title: tr("title"),
      icon: mdiDocker,
      component: DockerSettings,
      routes: ["general"],
    },
  ],
};
registerModule(moduleDefinition);
