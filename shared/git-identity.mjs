// A generic .local address cannot be linked to a GitHub account. Authentication
// still uses the user's credentials; automated data commits have their own identity.
export const AUTOMATED_GIT_IDENTITY = Object.freeze({ name: 'VibeDays Sync', email: 'sync@vibedays.local' });
