import { useId, useState } from "react";
import { Modal } from "./container-dialog";
import { Button, Icon, Notice, FolderPicker } from "@panasms/ui";
import { translator } from "@panasms/i18n";
import { mdiFolderOpenOutline, mdiPlus, mdiDeleteOutline } from "@mdi/js";
import {
  inherited,
  nodeAt,
  patchCompose,
  type Path,
  parseCompose,
} from "./compose-model";
import { isAlias } from "yaml";
const t = translator("containers");
type Model = ReturnType<typeof parseCompose>;
export function HostPath({
  label,
  value,
  change,
}: {
  label: string;
  value: string;
  change: (path: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="compose-host-path">
      <label htmlFor={id}>{label}</label>
      <div className="compose-line">
        <input
          id={id}
          value={value}
          onChange={(event) => change(event.target.value)}
        />
        <Button
          type="button"
          title={t("choose")}
          aria-label={t("choose") + " · " + label}
          onClick={() => setOpen(true)}
        >
          <Icon path={mdiFolderOpenOutline} />
        </Button>
      </div>
      {open && (
        <Modal title={label} close={() => setOpen(false)}>
          <FolderPicker
            policy="share"
            onChoose={(path) => {
              change(path);
              setOpen(false);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

function AddName({
  label,
  add,
}: {
  label: string;
  add: (name: string) => boolean;
}) {
  const [value, set] = useState("");
  const id = useId();
  const [touched, setTouched] = useState(false);
  const reserved = ["__proto__", "constructor", "prototype"].includes(value);
  const valid = !reserved && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
  const invalid = touched && !!value && !valid;
  return (
    <div className="compose-add-name">
      <label htmlFor={id}>{label}</label>
      <div className="compose-line">
        <input
          id={id}
          aria-invalid={invalid}
          aria-describedby={invalid ? id + "-error" : id + "-hint"}
          value={value}
          onBlur={() => setTouched(!!value && !valid)}
          onChange={(e) => {
            set(e.target.value);
            setTouched(false);
          }}
        />
        <Button
          title={label}
          disabled={!valid}
          onClick={() => {
            if (add(value)) set("");
          }}
        >
          <Icon path={mdiPlus} />
        </Button>
      </div>
      {invalid ? (
        <small id={id + "-error"} role="alert" className="error-text">
          {t(reserved ? "composeReservedName" : "composeNameRule")}
        </small>
      ) : (
        <small className="muted" id={id + "-hint"}>
          {t("composeNameRule")}
        </small>
      )}
    </div>
  );
}
function RestartPolicy({
  value,
  write,
}: {
  value: unknown;
  write: (next: string | undefined) => void;
}) {
  const current = String(value ?? "");
  const retries = /^on-failure(?::([0-9]+))?$/.exec(current);
  const policy = retries ? "on-failure" : current;
  const options = ["no", "always", "unless-stopped", "on-failure"];
  return (
    <div className="compose-restart">
      <label>
        {t("restartPolicy")}
        <select
          value={policy}
          onChange={(event) => write(event.target.value || undefined)}
        >
          <option value="">{t("restart.default")}</option>
          {current && !options.includes(policy) && (
            <option value={current}>{current}</option>
          )}
          {options.map((option) => (
            <option key={option} value={option}>
              {t("restart." + option)}
            </option>
          ))}
        </select>
      </label>
      {retries && (
        <label>
          {t("restart.retries")}
          <input
            type="number"
            min={0}
            step={1}
            placeholder={t("restart.unlimited")}
            value={retries[1] ?? ""}
            onChange={(event) => {
              const count = event.target.value;
              if (!count) write("on-failure");
              else if (/^[0-9]+$/.test(count)) write("on-failure:" + count);
            }}
          />
        </label>
      )}
    </div>
  );
}

export function Builder({
  text,
  images,
  parsed,
  change,
  code,
}: {
  text: string;
  images: string[];
  parsed: Model;
  change: (s: string) => void;
  code: () => void;
}) {
  const listId = useId();
  const services = parsed.model.services,
    names = Object.keys(services);
  const [selected, select] = useState(names[0] ?? ""),
    [error, report] = useState("");
  const name = names.includes(selected) ? selected : names[0],
    svc = services[name] ?? {},
    base = ["services", name];
  function set(path: Path, value: unknown, original = text) {
    try {
      let result = patchCompose(original, path, value);
      // Removing an override can expose a non-default policy from a YAML merge.
      if (
        path.length === 3 &&
        path[2] === "restart" &&
        value === undefined &&
        parseCompose(result).model.services[name]?.restart !== undefined
      ) {
        result = patchCompose(original, path, "no");
      }
      change(result);
      report("");
      return true;
    } catch (e) {
      report(t("composeEditYaml") + " " + (e as Error).message);
      return false;
    }
  }
  function add(path: Path, value: unknown) {
    if (nodeAt(parsed, path)) {
      report(t("composeExists"));
      return false;
    }
    return set(path, value);
  }
  function group(key: string, body: () => React.ReactNode) {
    const path = [...base, key],
      val = svc[key];
    const shared =
      val !== undefined &&
      (inherited(parsed, path) || isAlias(nodeAt(parsed, path)));
    if (!shared && (key === "image" || key === "restart")) return body();
    return (
      <fieldset>
        <legend>{t("builder." + key)}</legend>
        {shared ? (
          <Button onClick={() => set(path, val)}>{t("composeOverride")}</Button>
        ) : (
          body()
        )}
      </fieldset>
    );
  }
  function field(
    label: string,
    value: unknown,
    write: (s: string) => void,
    suggestions?: string[],
  ) {
    return (
      <label>
        {t(label)}
        <input
          type="text"
          list={suggestions?.length ? listId + label : undefined}
          inputMode={
            label === "hostPort" || label === "containerPort"
              ? "numeric"
              : undefined
          }
          value={String(value ?? "")}
          onChange={(e) => write(e.target.value)}
        />
        {suggestions?.length ? (
          <datalist id={listId + label}>
            {suggestions.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        ) : null}
      </label>
    );
  }
  const advanced = <Button onClick={code}>{t("composeEditYaml")}</Button>;
  const remove = (path: Path, label = t("remove")) => (
    <Button title={label} onClick={() => set(path, undefined)}>
      <Icon path={mdiDeleteOutline} />
    </Button>
  );
  function mappings(key: "ports" | "volumes") {
    const rows = svc[key] ?? [],
      path = [...base, key];
    if (!Array.isArray(rows)) return advanced;
    const volumes = Object.keys(parsed.model.volumes ?? {});
    function addRow() {
      const source = volumes[0] ?? "data";
      const row =
        key === "ports"
          ? { target: 80, published: "8080" }
          : { type: "volume", source, target: "/data" };
      try {
        const draft =
          key === "volumes" && !volumes.length
            ? patchCompose(text, ["volumes", source], {})
            : text;
        set(
          svc[key] ? [...path, rows.length] : path,
          svc[key] ? row : [row],
          draft,
        );
      } catch (e) {
        report(t("composeEditYaml") + " " + (e as Error).message);
      }
    }
    return (
      <>
        {rows.map((row: any, i: number) => {
          const p = [...path, i];
          let value = row;
          if (key === "ports" && typeof row !== "object") {
            const match =
              /^(?:(?:(\[[^\]]+\]|[\d.]+):)?([\d]*):)?(\d+)(?:\/(tcp|udp))?$/.exec(
                String(row),
              );
            if (!match)
              return (
                <div key={i}>
                  {String(row)} {advanced}
                </div>
              );
            value = {
              ...(match[1] ? { host_ip: match[1] } : {}),
              ...(match[2] ? { published: match[2] } : {}),
              target: +match[3],
              protocol: match[4] || "tcp",
            };
          } else if (key === "volumes" && typeof row === "string") {
            const [source, target, mode, ...rest] = row.split(":");
            if (
              rest.length ||
              (mode && !["ro", "rw"].includes(mode)) ||
              !target
            )
              return (
                <div key={i}>
                  {row} {advanced}
                </div>
              );
            value = {
              type: /^[./]/.test(source) ? "bind" : "volume",
              source,
              target,
              ...(mode === "ro" ? { read_only: true } : {}),
            };
          }
          if (!value || typeof value !== "object" || isAlias(nodeAt(parsed, p)))
            return <div key={i}>{advanced}</div>;
          const update = (k: string, v: unknown) =>
            typeof row === "object"
              ? set([...p, k], v)
              : set(p, { ...value, [k]: v });
          return (
            <div className={"compose-mapping compose-" + key} key={i}>
              {key === "ports" ? (
                <>
                  {field("hostPort", value.published, (v) =>
                    update("published", v),
                  )}
                  {field("containerPort", value.target, (v) =>
                    update("target", /^\d+$/.test(v) ? Number(v) : v),
                  )}
                  <label>
                    {t("protocol")}
                    <select
                      value={value.protocol ?? "tcp"}
                      onChange={(e) => update("protocol", e.target.value)}
                    >
                      {[
                        ...new Set([
                          "tcp",
                          "udp",
                          "sctp",
                          value.protocol ?? "tcp",
                        ]),
                      ].map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <label>
                    {t("composeMountType")}
                    <select
                      value={value.type}
                      onChange={(e) => update("type", e.target.value)}
                    >
                      {[...new Set([value.type, "bind", "volume"])].map((x) => (
                        <option key={x} value={x}>
                          {["volume", "bind"].includes(x) ? t("mount." + x) : x}
                        </option>
                      ))}
                    </select>
                  </label>
                  {value.type === "volume" ? (
                    <label>
                      {t("composeSource")}
                      <select
                        value={value.source ?? ""}
                        onChange={(e) => update("source", e.target.value)}
                      >
                        {[...new Set([value.source ?? "", ...volumes])].map(
                          (n) => (
                            <option key={n}>{n}</option>
                          ),
                        )}
                      </select>
                    </label>
                  ) : value.type === "bind" ? (
                    <HostPath
                      label={t("composeSource")}
                      value={String(value.source ?? "")}
                      change={(v) => update("source", v)}
                    />
                  ) : (
                    field("composeSource", value.source, (v) =>
                      update("source", v),
                    )
                  )}
                  {field("containerPath", value.target, (v) =>
                    update("target", v),
                  )}
                  <label>
                    <input
                      type="checkbox"
                      checked={!!value.read_only}
                      onChange={(e) => update("read_only", e.target.checked)}
                    />
                    {t("composeReadOnly")}
                  </label>
                </>
              )}
              {remove(
                p,
                t(
                  key === "ports" ? "composeRemovePort" : "composeRemoveMount",
                  { row: String(i + 1) },
                ),
              )}
            </div>
          );
        })}
        <Button onClick={addRow}>
          {t(key === "ports" ? "addPort" : "addMount")}
        </Button>
      </>
    );
  }
  function choices(key: "networks" | "depends_on", choices: string[]) {
    const current = svc[key],
      array = Array.isArray(current),
      path = [...base, key];
    return (
      <div className="compose-choices">
        {choices.map((n) => {
          const index = array ? current.indexOf(n) : -1,
            checked = array
              ? index >= 0
              : !!current && Object.hasOwn(current, n);
          return (
            <label key={n}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => {
                  if (!current) set(path, [n]);
                  else if (array)
                    set(
                      [...path, checked ? index : current.length],
                      checked ? undefined : n,
                    );
                  else
                    set(
                      [...path, n],
                      checked
                        ? undefined
                        : key === "depends_on"
                          ? { condition: "service_started" }
                          : {},
                    );
                }}
              />
              {n}
            </label>
          );
        })}
      </div>
    );
  }
  return (
    <div className="containers-form compose-builder">
      {error && <Notice error>{error}</Notice>}
      <div className="compose-services">
        <div className="compose-current">
          <label>
            {t("composeService")}
            <select
              value={name ?? ""}
              onChange={(e) => {
                select(e.target.value);
                report("");
              }}
            >
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          {name && remove(base, t("composeRemoveService", { name }))}
        </div>
        <AddName
          label={t("composeAddService")}
          add={(n) => {
            if (!add(["services", n], { image: "" })) return false;
            select(n);
            return true;
          }}
        />
      </div>
      {name && typeof svc === "object" && (
        <>
          {group("image", () =>
            field(
              "image",
              svc.image,
              (v) => set([...base, "image"], v),
              images,
            ),
          )}
          {group("ports", () => mappings("ports"))}
          {group("volumes", () => mappings("volumes"))}
          {group("environment", () => {
            const env = svc.environment || {},
              path = [...base, "environment"];
            return (
              <>
                {Object.entries(env).map(([k, v]) => {
                  const pair = Array.isArray(env),
                    raw = String(v ?? ""),
                    index = raw.indexOf("="),
                    label = pair ? raw.split("=")[0] : k;
                  const p = [...path, pair ? Number(k) : k];
                  return (
                    <div className="compose-line" key={k}>
                      <label>
                        {label}
                        <input
                          aria-label={label}
                          type="password"
                          value={
                            pair
                              ? index < 0
                                ? ""
                                : raw.slice(index + 1)
                              : String(v ?? "")
                          }
                          onChange={(e) =>
                            set(
                              p,
                              pair
                                ? label + "=" + e.target.value
                                : e.target.value,
                            )
                          }
                        />
                      </label>
                      {remove(p)}
                    </div>
                  );
                })}
                <AddName
                  label={t("addVariable")}
                  add={(n) =>
                    Array.isArray(env)
                      ? set([...path, env.length], n + "=")
                      : add([...path, n], "")
                  }
                />
              </>
            );
          })}
          {group("restart", () => (
            <RestartPolicy
              value={svc.restart}
              write={(v) => set([...base, "restart"], v)}
            />
          ))}
          <details>
            <summary>{t("composeAdvanced")}</summary>
            {group("depends_on", () =>
              choices(
                "depends_on",
                names.filter((n) => n !== name),
              ),
            )}
            {group("healthcheck", () => {
              const h = svc.healthcheck ?? {},
                test = h.test;
              return (
                <>
                  {!test || typeof test === "string" || test[0] === "CMD-SHELL"
                    ? field(
                        "composeCommand",
                        Array.isArray(test) ? test[1] : test,
                        (v) =>
                          set(
                            [...base, "healthcheck", "test"],
                            ["CMD-SHELL", v],
                          ),
                      )
                    : advanced}
                  {field(
                    "composeInterval",
                    h.interval,
                    (v) => set([...base, "healthcheck", "interval"], v),
                    ["5s", "10s", "30s", "1m", "5m"],
                  )}
                </>
              );
            })}
            {group("networks", () =>
              choices("networks", Object.keys(parsed.model.networks ?? {})),
            )}
          </details>
        </>
      )}
      <details>
        <summary>{t("composeResources")}</summary>
        {(["networks", "volumes"] as const).map((key) => (
          <fieldset key={key}>
            <legend>{t(key)}</legend>
            {Object.keys(parsed.model[key] || {}).map((k) => (
              <span key={k}>{k} </span>
            ))}
            <AddName
              label={t(
                key === "networks" ? "composeAddNetwork" : "composeAddVolume",
              )}
              add={(n) => add([key, n], {})}
            />
          </fieldset>
        ))}
      </details>
    </div>
  );
}
