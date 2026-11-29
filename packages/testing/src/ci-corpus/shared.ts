/** The branch the driver pushes for a `pull_request` case; its pull request targets `main`. */
export const PULL_REQUEST_HEAD = "corpus-change";

export const TRIGGER_RUNTIME =
  "Which pushes and pull request activity start a run is decided before any runner, and is shown by the trigger tests named on the page.";

/**
 * How a case's workflow names its forge action (`setup.forgeAction`): the driver writes the
 * action repository's owner and name in its place.
 */
export const FORGE_ACTION = "corpus-owner/corpus-action";
