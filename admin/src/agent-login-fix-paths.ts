/**
 * Where a broken login is fixed. Shared by the agent overview and the links in
 * the config bundle, so both point at the same place.
 */

export interface LoginFixPaths {
  modelLogin: string;
  githubLogin: string;
}

export type LoginFixSection = "connections" | "environment";

export function loginFixPaths(
  href: (section: LoginFixSection) => string,
  modelSignInAvailable: boolean,
): LoginFixPaths {
  return {
    modelLogin: modelSignInAvailable
      ? `${href("connections")}#model-sign-in`
      : `${href("environment")}#env-vars`,
    githubLogin: `${href("connections")}#github-connection`,
  };
}
