/** The HRMS sign-in behind a connection is over. The person has to sign in and connect again. */
export class SessionEnded extends Error {}

/** The person is signed in, but their plan, role or project no longer allows this. Connecting again does not help. */
export class AccessDenied extends Error {}
