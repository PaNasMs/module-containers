import { useState, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Notice } from "@panasms/ui";
import { translator } from "@panasms/i18n";
import { request } from "@panasms/client";
import { Modal } from "./container-dialog";

const t = translator("containers");
const api = <T,>(path: string, body?: unknown) =>
  request<T>("module-api/containers/" + path, body ? "POST" : "GET", body);

export function Console({ id, running }: { id: string; running: boolean }) {
  const [command, setCommand] = useState("id");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{
    command: string;
    text: string;
    limited: boolean;
  }>();
  async function run() {
    if (!running || busy) return;
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const output = await api<{ text: string; limited: boolean }>("console", {
        id,
        command,
      });
      setResult({ command, ...output });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="containers-form">
      <p>{t("consoleHint")}</p>
      {!running && <Notice>{t("consoleStopped")}</Notice>}
      <label className="field">
        {t("command")}
        <select
          value={command}
          disabled={busy || !running}
          onChange={(event) => setCommand(event.target.value)}
        >
          {Object.entries({
            id: "id",
            pwd: "pwd",
            date: "date -u",
            df: "df -h",
            uname: "uname -a",
          }).map(([key, title]) => (
            <option key={key} value={key}>
              {title}
            </option>
          ))}
        </select>
      </label>
      <Button
        className="primary"
        disabled={!running || busy}
        onClick={() => void run()}
      >
        {t(busy ? "runningCommand" : "runCommand")}
      </Button>
      {error && <Notice error>{error}</Notice>}
      {result && (
        <>
          <p role="status">
            {t(result.limited ? "consoleLimited" : "consoleFinished", {
              command: result.command,
            })}
          </p>
          <pre className="container-log" tabIndex={0}>
            {result.text || t("empty")}
          </pre>
        </>
      )}
    </div>
  );
}

type Registry = { host: string; username: string; revision: string };
const registryKey = ["containers", "registries"];
export function Registries() {
  const q = useQueryClient();
  const list = useQuery({
    queryKey: registryKey,
    queryFn: () => api<Registry[]>("registries"),
    retry: false,
  });
  const [entry, setEntry] = useState<Registry | null>(null);
  const [remove, setRemove] = useState(false);
  const [password, setPassword] = useState("");
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notice = useRef<HTMLDivElement>(null);
  function open(item: Registry, removing = false) {
    setEntry(item);
    setRemove(removing);
    setHost(item.host);
    setUsername(item.username);
    setPassword("");
    setError("");
  }
  function close() {
    setEntry(null);
    setPassword("");
    setError("");
  }
  async function submit() {
    if (!entry || busy) return;
    setBusy(true);
    setError("");
    try {
      await api(
        remove ? "registries/remove" : "registries/save",
        remove ? entry : { host, username, password, revision: entry.revision },
      );
      close();
      await q.invalidateQueries({ queryKey: registryKey });
      window.dispatchEvent(
        new CustomEvent("panasms:toast", {
          detail: t(remove ? "registryRemoved" : "registrySaved"),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      requestAnimationFrame(() => notice.current?.focus());
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h3>{t("registries")}</h3>
      <p className="muted">{t("registryHint")}</p>
      {list.isPending ? (
        <p>{t("loading")}</p>
      ) : list.error ? (
        <>
          <Notice error>{list.error.message}</Notice>
          <Button onClick={() => void list.refetch()}>{t("refresh")}</Button>
        </>
      ) : (
        <>
          {list.data?.map((item) => (
            <div key={item.host} className="containers-registry">
              <strong>
                {item.host} · {item.username}
              </strong>
              <Button onClick={() => open(item)}>{t("replaceToken")}</Button>
              <Button onClick={() => open(item, true)}>{t("remove")}</Button>
            </div>
          ))}
          <Button
            onClick={() => open({ host: "", username: "", revision: "" })}
          >
            {t("addRegistry")}
          </Button>
        </>
      )}
      {entry && (
        <Modal
          compact={remove}
          title={t(
            remove
              ? "removeRegistry"
              : entry.host
                ? "replaceToken"
                : "addRegistry",
          )}
          close={close}
          busy={busy}
          dirty={
            !remove &&
            (host !== entry.host || username !== entry.username || !!password)
          }
          footer={
            <>
              <Button data-dialog-cancel onClick={close}>
                {t("cancel")}
              </Button>
              <Button
                className={remove ? "danger" : "primary"}
                onClick={() => void submit()}
                disabled={
                  busy ||
                  (!remove && (!host.trim() || !username.trim() || !password))
                }
              >
                {t(remove ? "removeRegistry" : "saveRegistry")}
              </Button>
            </>
          }
        >
          {remove ? (
            <p>
              <strong>
                {entry.host} · {entry.username}
              </strong>{" "}
              {t("revokeHint")}
            </p>
          ) : (
            <div className="containers-form">
              <label className="field">
                {t("registryHost")}
                <input
                  autoComplete="off"
                  disabled={!!entry.host}
                  placeholder="ghcr.io"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                />
              </label>
              <label className="field">
                {t("registryUser")}
                <input
                  autoComplete="off"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </label>
              <label className="field">
                {t("registryPassword")}
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
            </div>
          )}
          {error && (
            <div ref={notice} tabIndex={-1}>
              <Notice error>{error}</Notice>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}
