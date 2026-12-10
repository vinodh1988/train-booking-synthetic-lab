import { execution } from "@dynatrace-sdk/automation-utils";
import { credentialVaultEntriesClient } from "@dynatrace-sdk/client-credential-vault";

export default async function () {
  const { params = {}, input } = await execution();
  const event = params.event ?? {};
  const externalId = event.display_id ?? event["event.id"] ?? input?.problem_id;
  if (typeof externalId !== "string" || !externalId.trim()) throw new Error("Missing problem ID");
  const credential = await credentialVaultEntriesClient.getCredentialVaultEntryDetails({ entryId: __VAULT__ });
  if (!credential.username || !credential.password) throw new Error("Missing Basic webhook credential");
  const entity = event["root_cause.smartscape_entity"];
  const entityType = typeof entity?.type === "string" ? entity.type.toUpperCase() : "";
  const analysis = /^[A-Z][A-Z0-9_]{0,49}$/.test(entityType) ? { source: "davis", entityType } : undefined;
  const response = await fetch(__ENDPOINT__, {
    method: "POST", redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(credential.username + ":" + credential.password),
    },
    body: JSON.stringify({ externalId, title: "Train booking synthetic problem", service: "Train Booking", analysis }),
  });
  if (!response.ok) throw new Error("Issue board returned HTTP " + response.status);
  const result = await response.json();
  return { externalId, created: result.created, status: result.issue.status };
}
