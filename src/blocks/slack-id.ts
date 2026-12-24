const ID = "[A-Z0-9]{2,20}$";
const USER = new RegExp(`^[UW]${ID}`, "u");
const CONVERSATION = new RegExp(`^[CG]${ID}`, "u");
const USER_GROUP = new RegExp(`^S${ID}`, "u");

/** A person's id (`U…`, `W…`). */
export const isUserId = (id: string): boolean => USER.test(id);

/** A public or private channel's id (`C…`, `G…`). */
export const isConversationId = (id: string): boolean => CONVERSATION.test(id);

/** A user group's id (`S…`). */
export const isUserGroupId = (id: string): boolean => USER_GROUP.test(id);
