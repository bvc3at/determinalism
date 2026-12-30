/** The run was rejected before the agent started: bad options, scenario, or environment. */
export class SetupError extends Error {
  override name = "SetupError";
}
