import { Injectable, Optional } from '@nestjs/common';
import type { ConversationRow } from '../../inbox/conversations/dto/contract';
import { InboxService } from '../../inbox/inbox.service';
import { ConversationDetailService } from '../../inbox/conversations/services/conversation-detail.service';
import { ConversationListService } from '../../inbox/conversations/services/conversation-list.service';
import { ConversationMutationsService } from '../../inbox/conversations/services/conversation-mutations.service';
import { InboxNotesService } from '../../inbox/conversations/services/inbox-notes.service';
import { CommentActionsService } from '../../inbox/conversations/services/comment-actions.service';
import { SavedRepliesService } from '../../inbox/conversations/services/saved-replies.service';
import { InboxSettingsService } from '../../inbox/conversations/services/inbox-settings.service';
import { ScheduledMessagesService } from '../../inbox/services/scheduled-messages.service';
import { ContactsService } from '../../inbox/contacts/contacts.service';
import { ContactsReadService } from '../../inbox/contacts/contacts-read.service';
import { WhatsAppNewMessageService } from '../../inbox/whatsapp-new-message/whatsapp-new-message.service';
import { TemplatePickerService } from '../../whatsapp-templates/services/template-picker.service';
import { WorkspaceMembersService } from '../../workspace-members/workspace-members.service';
import { MediaItemService } from '../../media-library/services/media-item.service';
import { MaestroToolFeatures } from './tool-features.service';
import type { ToolFeatureChecker } from './tool-features.types';

/**
 * Every service the inbox, contacts and WhatsApp action tools call, as the
 * narrow slice each tool uses. The tools call the SAME service methods the
 * REST routes call, with the workspace and user taken from ctx only.
 */
export interface InboxActionDeps {
  inbox: Pick<
    InboxService,
    | 'sendDm'
    | 'reply'
    | 'commentOnPost'
    | 'reactToDm'
    | 'editDm'
    | 'deleteDm'
    | 'sendDmTemplate'
  >;
  detail: Pick<ConversationDetailService, 'getDetail' | 'getProfile'>;
  list: Pick<ConversationListService, 'list'>;
  mutations: Pick<
    ConversationMutationsService,
    'bulk' | 'markRead' | 'remove' | 'restore'
  >;
  notes: Pick<InboxNotesService, 'create' | 'remove'>;
  comments: Pick<
    CommentActionsService,
    'like' | 'hide' | 'delete' | 'privateReply'
  >;
  scheduled: Pick<ScheduledMessagesService, 'list' | 'create' | 'cancel'>;
  savedReplies: Pick<
    SavedRepliesService,
    'list' | 'create' | 'update' | 'remove'
  >;
  settings: Pick<InboxSettingsService, 'get' | 'update'>;
  contacts: Pick<ContactsService, 'create' | 'update' | 'remove' | 'bulkTags'>;
  contactsRead: Pick<ContactsReadService, 'list' | 'get' | 'tags'>;
  waNewMessage: Pick<
    WhatsAppNewMessageService,
    'resolve' | 'recordConsent' | 'health'
  >;
  templatePicker: Pick<TemplatePickerService, 'forThread'>;
  members: Pick<WorkspaceMembersService, 'getMembers'>;
  /** The workspace's own library, for "send the photo from my library". */
  libraryItems: { findOne(workspaceId: string, id: string): Promise<unknown> };
  /**
   * Launch gates that depend on the CONVERSATION (its platform), which a
   * policy cannot know from the arguments alone. Absent in specs that do not
   * exercise them; always provided in the app.
   */
  features?: ToolFeatureChecker;
}

/** Narrowed for helpers that only read a conversation's row. */
export type RowOnly = Pick<
  ConversationRow,
  'id' | 'platform' | 'kind' | 'title' | 'threadKey' | 'channelId'
>;

/**
 * The Nest provider behind `InboxActionDeps`: one injectable, so
 * MaestroService gains a single optional constructor argument.
 */
@Injectable()
export class MaestroInboxActionServices implements InboxActionDeps {
  constructor(
    readonly inbox: InboxService,
    readonly detail: ConversationDetailService,
    readonly list: ConversationListService,
    readonly mutations: ConversationMutationsService,
    readonly notes: InboxNotesService,
    readonly comments: CommentActionsService,
    readonly scheduled: ScheduledMessagesService,
    readonly savedReplies: SavedRepliesService,
    readonly settings: InboxSettingsService,
    readonly contacts: ContactsService,
    readonly contactsRead: ContactsReadService,
    readonly waNewMessage: WhatsAppNewMessageService,
    readonly templatePicker: TemplatePickerService,
    readonly members: WorkspaceMembersService,
    readonly libraryItems: MediaItemService,
    @Optional() readonly features?: MaestroToolFeatures,
  ) {}
}
