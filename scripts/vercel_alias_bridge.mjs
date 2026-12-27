// Run in the connected publisher. The callbacks unwrap Vercel responses,
// throw on connector errors and never retry a write. No token on either host.
export async function guardedAlias(event, getAlias, assignAlias) {
  const alias = "finalclinic.fyi";
  const teamId = "team_X2m0ic4NS292Ma0HsD1T6eDf";
  const projectId = "prj_QQmq4y7N7KoTKWKXXOcPrfcERUnB";
  const deployment = /^dpl_[A-Za-z0-9]{16,64}$/;
  function owner(data) {
    const { updatedAt, deploymentId, redirect } = data;
    if (data.alias !== alias || data.projectId !== projectId || data.deletedAt != null ||
        redirect !== null || !deployment.test(deploymentId) ||
        !Number.isSafeInteger(updatedAt) || updatedAt < 1e12 || updatedAt >= 1e13) {
      throw new Error("Invalid direct alias");
    }
    return { alias, projectId, deploymentId, updatedAt, redirect };
  }
  const read = async () => owner(await getAlias({ teamId, projectId, idOrAlias: alias }));
  if (event.action === "get_alias") return read();
  if (event.action !== "assign_if_current" || typeof event.target !== "string" ||
      !deployment.test(event.target)) throw new Error("Invalid operation");
  const expected = owner(event.expected);
  // Vercel offers no If-Match on this operation. Keep the publisher lock and
  // run this last read and the single write together with no intervening I/O.
  const current = await read();
  if (current.deploymentId !== expected.deploymentId || current.updatedAt !== expected.updatedAt ||
      current.deploymentId === event.target) throw new Error("Owner changed");
  await assignAlias({ teamId, id: event.target, requestBody: { alias, redirect: null } });
  const after = await read();
  if (after.deploymentId !== event.target || after.updatedAt <= current.updatedAt) {
    throw new Error("Unconfirmed assignment");
  }
  return after;
}
