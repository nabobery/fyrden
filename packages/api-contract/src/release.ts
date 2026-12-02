/**
 * The product release this checkout builds, for upgrade order only: `fyrden upgrade` refuses
 * to install release N+1 over anything but release N. A release increments it by one; it is
 * independent of `API_RPC_VERSION`, the read model protocol and package versions.
 *
 * `fyrden upgrade` reads this file as text from the checkout it deploys, so it must keep
 * exactly this one-line form.
 */
export const FYRDEN_RELEASE = 1;
