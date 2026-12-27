import { looksLikePowerOrderFilename, matchStandFromFilename, normalizeStandKey } from "@vmp/shared";

type Stand = { standNumber: string; sponsorCompanyName: string };

export type PacketUpload = {
  id: string;
  name?: string;
  filename: string;
  checksum: string;
  storageKey: string;
  uploadedAt: Date | null;
  createdAt: Date;
  /** True for a per-stand extra file, which only exists once something was uploaded. */
  extra: boolean;
  reuploadRequests?: Date[];
};

export type FormUpload = {
  standNumber: string;
  revoked: boolean;
  available: boolean;
  fromPacket: boolean;
  filename: string;
  checksum: string;
  storageKey: string;
  uploadedAt: Date;
};

export type UploadHistory = {
  standNumber: string;
  fromPowerField: boolean;
  reuploaded: boolean;
  firstUploadedAt: Date | null;
};

const OVERWRITE_GAP_MS = 60_000;

function identity(file: { checksum: string; storageKey: string }) {
  return file.checksum || file.storageKey;
}

function uniqueStand(values: string[]) {
  const keys = new Set(values.filter(Boolean));
  return keys.size === 1 ? [...keys][0]! : "";
}

/**
 * Work out which stand each listed power-order PDF belongs to and whether it replaced an earlier one.
 * Copies of the same PDF (same checksum) count as one upload.
 */
export function powerUploadHistory(stands: Stand[], packets: PacketUpload[], forms: FormUpload[]) {
  const standKeys = stands.map((stand) => normalizeStandKey(stand.standNumber)).filter(Boolean);
  const single = stands.length <= 1 ? standKeys[0] || "" : "";
  const label = new Map(stands.map((stand) => [normalizeStandKey(stand.standNumber), stand.standNumber] as const));
  const known = (value: string) => {
    const key = normalizeStandKey(value);
    return label.has(key) ? key : "";
  };
  const named = (filename: string) => (filename ? known(matchStandFromFilename(filename, stands)?.standNumber || "") : "");

  const formsByIdentity = new Map<string, FormUpload[]>();
  for (const form of forms) {
    const key = identity(form);
    formsByIdentity.set(key, [...(formsByIdentity.get(key) ?? []), form]);
  }

  const isPower = (packet: PacketUpload) =>
    !packet.extra ||
    formsByIdentity.has(identity(packet)) ||
    looksLikePowerOrderFilename(packet.filename) ||
    looksLikePowerOrderFilename(packet.name || "");

  const formStand = (id: string, storageKey?: string) => {
    const copies = (formsByIdentity.get(id) ?? []).filter((form) => !form.revoked);
    const same = storageKey ? copies.filter((form) => form.storageKey === storageKey) : [];
    return (
      uniqueStand(same.filter((form) => form.available).map((form) => known(form.standNumber))) ||
      uniqueStand(same.map((form) => known(form.standNumber))) ||
      uniqueStand(copies.filter((form) => form.available).map((form) => known(form.standNumber))) ||
      uniqueStand(copies.map((form) => known(form.standNumber))) ||
      uniqueStand(copies.filter((form) => !form.fromPacket).map((form) => known(form.standNumber)))
    );
  };

  const packetStand = new Map<string, string>();
  for (const packet of packets) {
    const key = single || named(packet.filename) || named(packet.name || "") || formStand(identity(packet), packet.storageKey);
    packetStand.set(packet.id, key);
  }

  const powerPackets = packets
    .filter(isPower)
    .sort((left, right) => (right.uploadedAt?.getTime() ?? 0) - (left.uploadedAt?.getTime() ?? 0));

  const identityStand = new Map<string, string>();
  for (const packet of powerPackets) {
    const id = identity(packet);
    const key = packetStand.get(packet.id);
    if (key && !identityStand.has(id)) identityStand.set(id, key);
  }
  for (const [id, copies] of formsByIdentity) {
    if (identityStand.has(id)) continue;
    const byName = uniqueStand(copies.map((form) => named(form.filename)));
    identityStand.set(id, single || byName || formStand(id));
  }

  type Event = { id: string; at: number };
  const events = new Map<string, Event[]>();
  const add = (id: string, at: Date | null) => {
    const key = identityStand.get(id);
    if (key === undefined || !at) return;
    events.set(key, [...(events.get(key) ?? []), { id, at: at.getTime() }]);
  };
  for (const form of forms) add(identity(form), form.uploadedAt);
  for (const packet of powerPackets) add(identity(packet), packet.uploadedAt);

  const result = new Map<string, UploadHistory>();
  for (const packet of packets) {
    const id = identity(packet);
    const key = packetStand.get(packet.id) || "";
    const at = packet.uploadedAt?.getTime() ?? 0;
    const history = isPower(packet) && identityStand.get(id) === key ? (events.get(key) ?? []) : [];
    const earlier = history.filter((event) => event.id !== id && event.at < at).map((event) => event.at);
    for (const other of powerPackets) {
      if (!other.extra || identity(other) !== id || packetStand.get(other.id) !== key) continue;
      const created = other.createdAt.getTime();
      const overwritten =
        (other.uploadedAt?.getTime() ?? 0) - created > OVERWRITE_GAP_MS &&
        !history.some((event) => event.id === id && event.at <= created + OVERWRITE_GAP_MS);
      if (overwritten && created < at) earlier.push(created);
    }
    const requests = stands.length <= 1 && isPower(packet)
      ? powerPackets.flatMap((other) => other.reuploadRequests ?? [])
      : (packet.reuploadRequests ?? []);
    const requested = requests.map((date) => date.getTime()).filter((date) => date < at);
    const reuploaded = earlier.length > 0 || requested.length > 0;
    const times = [...history.map((event) => event.at), ...earlier];
    result.set(packet.id, {
      standNumber: label.get(key) || "",
      fromPowerField: formsByIdentity.has(id),
      reuploaded,
      firstUploadedAt: reuploaded && times.length && Math.min(...times) < at ? new Date(Math.min(...times)) : null,
    });
  }
  return result;
}
