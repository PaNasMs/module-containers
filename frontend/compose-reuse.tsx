import { Link } from "react-router-dom";
import { Button, Notice } from "@panasms/ui";
import { translator } from "@panasms/i18n";
const tr = translator("containers");

export type Binding = {
  service: string;
  containerId: string;
  host: string;
  network: string;
  networkId: string;
  clients: string[];
};
export function sameBindings(left: Binding[], right: Binding[]) {
  return (
    left.length === right.length &&
    left.every((b) =>
      right.some(
        (other) =>
          other.service === b.service &&
          other.containerId === b.containerId &&
          other.host === b.host &&
          other.networkId === b.networkId &&
          other.network === b.network &&
          other.clients.length === b.clients.length &&
          b.clients.every((client) => other.clients.includes(client)),
      ),
    )
  );
}
type Candidate = {
  containerId: string;
  host: string;
  image: string;
  ports: string[] | null;
  networks: { Id: string; Name: string }[] | null;
};
export type Discovery = {
  matches?: {
    service: string;
    image: string;
    candidates: Candidate[];
    suggested: string[] | null;
  }[];
  clients: string[];
};
export function validSelection(info: Discovery, selection: Binding[]) {
  return selection.every(
    (b) =>
      info.matches?.some(
        (m) =>
          m.service === b.service &&
          m.candidates.some(
            (c) =>
              c.containerId === b.containerId &&
              c.host === b.host &&
              c.networks?.some(
                (n) => n.Id === b.networkId && n.Name === b.network,
              ),
          ),
      ) &&
      b.clients.every(
        (client) =>
          info.clients.includes(client) &&
          !selection.some((other) => other.service === client),
      ),
  );
}

export function Connections({
  bindings,
  updated,
}: {
  bindings: Binding[];
  updated?: string[];
}) {
  if (!bindings.length) return null;
  return (
    <section className="compose-connections">
      <h3>{tr("reuse.external")}</h3>
      <p>{tr("reuse.override")}</p>
      {bindings.map((b) => (
        <div key={b.service}>
          <strong>
            {b.service} → {b.host}
          </strong>{" "}
          · {b.network} · {b.clients.join(", ")}
          <p>{tr("reuse.endpoint", { host: b.host })}</p>
        </div>
      ))}
      {updated?.length ? (
        <p>{tr("reuse.updated", { keys: updated.join(", ") })}</p>
      ) : null}
    </section>
  );
}

export function ReusePicker({
  info,
  selection,
  change,
}: {
  info: Discovery;
  selection: Binding[];
  change: (next: Binding[]) => void;
}) {
  const valid = validSelection(info, selection);
  return (
    <section className="compose-connections">
      <h3>{tr("reuse.title")}</h3>
      <p>{tr("reuse.hint")}</p>
      {!valid && (
        <Notice error>
          {tr("reuse.stale")}{" "}
          <Button onClick={() => change([])}>{tr("reuse.clear")}</Button>
        </Notice>
      )}
      {info.matches?.map(({ service, image, candidates, suggested }) => {
        const selected = selection.find((b) => b.service === service);
        const others = selection.filter((b) => b.service !== service);
        const clients = info.clients.filter(
          (n) => n !== service && !others.some((b) => b.service === n),
        );
        function choose(c: Candidate, net: { Name: string; Id: string }) {
          change([
            ...others.map((b) => ({
              ...b,
              clients: b.clients.filter((n) => n !== service),
            })),
            {
              service,
              host: c.host,
              containerId: c.containerId,
              network: net.Name,
              networkId: net.Id,
              clients: clients.filter((n) => suggested?.includes(n)),
            },
          ]);
        }
        return (
          <fieldset key={service}>
            <legend>
              <strong>{service}</strong> · {image}
            </legend>
            <label>
              <input
                type="radio"
                name={"reuse-" + service}
                checked={!selected}
                onChange={() => change(others)}
              />
              {tr("reuse.create")}
            </label>
            {candidates.map((c) => (
              <div key={c.containerId}>
                <Link
                  target="_blank"
                  rel="noopener noreferrer"
                  to={"/containers/containers/" + c.containerId + "/details"}
                >
                  {c.host}
                </Link>{" "}
                · {c.image}
                {c.ports?.length ? " · " + c.ports.join(", ") : null}
                {info.clients.length === 1 ? (
                  <p>{tr("reuse.single")}</p>
                ) : c.networks?.length ? (
                  c.networks.map((net) => (
                    <label key={net.Id}>
                      <input
                        type="radio"
                        name={"reuse-" + service}
                        checked={
                          selected?.containerId === c.containerId &&
                          selected.networkId === net.Id
                        }
                        onChange={() => choose(c, net)}
                      />
                      {tr("reuse.use", { host: c.host, network: net.Name })}
                    </label>
                  ))
                ) : (
                  <p>{tr("reuse.noNetwork")}</p>
                )}
              </div>
            ))}
            {selected && (
              <>
                <strong>{tr("reuse.clients")}</strong>
                <div className="compose-choices">
                  {clients.map((client) => (
                    <label key={client}>
                      <input
                        type="checkbox"
                        checked={selected.clients.includes(client)}
                        onChange={(e) =>
                          change([
                            ...others,
                            {
                              ...selected,
                              clients: e.target.checked
                                ? [...selected.clients, client]
                                : selected.clients.filter((n) => n !== client),
                            },
                          ])
                        }
                      />
                      {client}
                    </label>
                  ))}
                </div>
                {!selected.clients.length && (
                  <p role="status">{tr("reuse.clientRequired")}</p>
                )}
              </>
            )}
          </fieldset>
        );
      })}
      {!!selection.length && <p>{tr("reuse.notice")}</p>}
    </section>
  );
}
