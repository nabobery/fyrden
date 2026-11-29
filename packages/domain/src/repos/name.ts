/**
 * Repository names as GitHub accepts them: 1-100 letters, digits, `.`, `_`
 * and `-`; not `.` or `..`; not ending in `.git`, ignoring case (git URLs
 * strip that suffix, so such a name could not be addressed).
 */
export const REPO_NAME_PATTERN = /^(?!\.{1,2}$)(?!.*\.[Gg][Ii][Tt]$)[A-Za-z0-9._-]{1,100}$/;
