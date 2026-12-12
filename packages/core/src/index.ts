/** Everything the CLI, the desktop app, the API and the MCP server share. */

export { VERSION } from "./version.ts";

export type {
  Account,
  AccountArchive,
  AccountMirror,
  AuthKind,
  CredentialField,
  LoginContext,
  MediaItem,
  Network,
  NetworkCapabilities,
  PostInput,
  PostResult,
  PostStats,
  Profile,
  FollowResult,
  TimelineItem,
} from "./net/types.ts";

export { NETWORKS, getNetwork, requireNetwork, registerNetwork, networksByCategory, authSummary } from "./net/registry.ts";
export {
  CALLBACK_PORT,
  REDIRECT_URI,
  openBrowser,
  authorize,
  refresh,
  currentToken,
  callbackFrom,
  OAUTH_FIELDS,
  PASTE_FIELD,
  REDIRECT_NOTE,
  type OAuth2Config,
  type TokenSet,
} from "./net/oauth2.ts";

export {
  listAccounts,
  getAccount,
  accountsFor,
  saveAccount,
  removeAccount,
  resolveTargets,
  isArchived,
  isMirror,
  isOffLimits,
  accountStatus,
  mirrorAccounts,
  setMirror,
  clearMirror,
  describeArchive,
  ArchivedAccountError,
  refuseArchived,
  archivedAccounts,
  archiveAccount,
  restoreAccount,
  unlock,
  needsPassphrase,
  activePassphrase,
  resetAccountCache,
  getPluginSecrets,
  setPluginSecrets,
  listDirectoryAccounts,
  getDirectoryAccount,
  saveDirectoryAccount,
  removeDirectoryAccount,
} from "./store/accounts.ts";

export type {
  Directory,
  DirectoryAccount,
  DirectoryCapabilities,
  Listing,
  ListingInput,
  Vocabulary,
} from "./directories/types.ts";
export {
  DIRECTORIES,
  listDirectories,
  getDirectory,
  requireDirectory,
  registerDirectory,
  unregisterDirectory,
  addCustomDirectory,
  removeCustomDirectory,
  resetDirectoryCache,
} from "./directories/registry.ts";
export { CATALOG, catalogEntry, type CatalogEntry } from "./directories/catalog.ts";
export { mcpDirectory, resolveTools, type CustomDirectoryConfig } from "./directories/custom.ts";
export {
  buildListing,
  submitListing,
  submitUrl,
  loginDirectory,
  logoutDirectory,
  directoryStatus,
  requireDirectoryAccount,
  deriveName,
  deriveDescription,
  type BuildOptions,
  type BuiltListing,
  type SubmitResult,
} from "./directories/submit.ts";
export { McpClient, McpToolError, parseMessage, MCP_PROTOCOL_VERSION, type McpTool, type McpServerInfo } from "./directories/mcp.ts";
export { listQueue, enqueue, updateQueued, removeQueued, dropQueuedFor, duePosts, type QueuedPost } from "./store/queue.ts";
export { listHistory, recordHistory, clearHistory, type HistoryEntry } from "./store/history.ts";
export { listEngagement, recordEngagement, clearEngagement } from "./store/engagement.ts";
export {
  postsPerDay,
  postsPerHour,
  byNetwork,
  totals,
  topPosts,
  needsRefresh,
  type DayBucket,
  type NetworkBreakdown,
  type Totals,
  type RankedPost,
  type EngagementRecord,
} from "./core/analytics.ts";
export { refreshEngagement, type RefreshResult } from "./core/refresh.ts";
export { loadSettings, saveSettings, effectiveRecap, effectiveLinks, DEFAULT_SETTINGS, type Settings, type CustomDirectorySetting, type SkillSettings } from "./store/settings.ts";
export {
  collect,
  seal,
  open as openBundle,
  apply as applyBundle,
  describe as describeBundle,
  BUNDLE_VERSION,
  type BundleFile,
  type BundlePayload,
  type ApplyResult,
} from "./store/bundle.ts";
export {
  vaultExists,
  vaultMode,
  rekeyVault,
  readVault,
  VaultLockedError,
  deriveVaultKey,
  verifyVaultKey,
  unlockSession,
  lockSession,
  sessionStatus,
  parseUnlockTtl,
  UNLOCK_DEFAULT_TTL_SECONDS,
} from "./util/crypto/vault.ts";
export { startUnlockServer, daemonRequest, borrowDaemonUnlock, unlockSocketPath } from "./core/unlock-socket.ts";
export * as cloud from "./store/cloud.ts";
// The outbox: posts connected apps queued on myna cloud, posted from here.
export { runOutbox, describeOutboxTurn, outboxActive, setOutboxEnabled, composeText as outboxText, settle as settleOutbox, readLedger as readOutboxLedger, cloudOutbox, type OutboxItem, type OutboxTurn, type OutboxDeps } from "./core/outbox.ts";
// Settings sync with myna cloud, through @profullstack/synconfig.
export * as synconfig from "./store/synconfig.ts";

export { postToAll, postPaced, slotsFor, refuseDuplicateTitles, tailor, charsFor, summarize, utmPlan, type ComposeOptions, type TargetResult, type PostOutcome, type PacedOptions, type PacedOutcome } from "./core/poster.ts";
export {
  DEFAULT_UTM,
  hostMatches,
  hostOf,
  ownedHosts,
  slugifyTag,
  stampLinks,
  stampUrl,
  utmParams,
  type UtmContext,
  type UtmPlan,
  type UtmSettings,
} from "./core/utm.ts";
export {
  planTargets,
  pacingRules,
  nextSlotFor,
  nextUnderCap,
  lastPerNetwork,
  bookingsPerNetwork,
  bookingsPerAccount,
  recentDuplicate,
  describeMs,
  DEFAULT_PACING,
  DAY_MS,
  type PacingSettings,
  type PacingRules,
  type Plan,
  type PlannedTarget,
  type AccountLimits,
} from "./core/pacing.ts";
export {
  pickRotation,
  recordRotation,
  loadRotation,
  saveRotation,
  rotationGroup,
  type RotateMode,
  type RotationPick,
  type RotationState,
  type PickResult,
} from "./core/rotate.ts";
export {
  TEMPLATE_VERSION,
  DEFAULT_SKILL_SLUG,
  skillKindFor,
  templateLimits,
  networkTemplate,
  accountTemplate,
  profileUrlFor,
  ensureNetworkSkill,
  ensureAccountSkill,
  initSkills,
  readNetworkSkill,
  listAccountSkills,
  readAccountSkill,
  addAccountSkill,
  removeAccountSkill,
  pinDefaultSkill,
  setRotation,
  selectSkill,
  takeSkill,
  resolveSkill,
  mergeLimits,
  planLimitsFor,
  titleOf,
  duplicateTitle,
  skillTargets,
  findSkillTarget,
  directoryAsAccount,
  handleSlug,
  safeSlug,
  type SkillFile,
  type SkillFrontmatter,
  type SkillKind,
  type SkillLimits,
  type Selection,
  type ResolvedSkill,
  type ResolvedLimits,
  type InitResult,
} from "./core/skills.ts";
export {
  TYPE_TEMPLATES,
  TYPE_TEMPLATE_VERSION,
  BUILTIN_TYPES,
  DEFAULT_BLOG_TYPE,
  DEFAULT_SOCIAL_TYPE,
  typeTemplate,
  ensureTypeSkill,
  initTypeSkills,
  readTypeSkill,
  requireTypeSkill,
  listTypeSkills,
  addTypeSkill,
  removeTypeSkill,
  defaultTypeFor,
  typeAllows,
  refusedTargets,
  refuseTypeMismatch,
  bookingsForType,
  typeCapFor,
  type TypeSkill,
} from "./core/post-types.ts";
export { parseSkill, serializeSkill, typeSkillPath, listTypeSlugs, TYPES_DIR, type TypeFrontmatter, skillsDir, networkSkillPath, accountSkillPath, accountSkillDir, listSkillNetworks, listSkillAccountDirs, SKILLS_DIR, type SkillSource } from "./store/skills.ts";
export { runEvergreen, pickEvergreen, evergreenText, lastEvergreen, DEFAULT_EVERGREEN, EVERGREEN_MARK, type EvergreenSettings, type EvergreenRun, type EvergreenPick } from "./core/evergreen.ts";
export { runMirrors, selectOriginals, describeMirrorTurn, readMirrorState, mirrorActor, MIRROR_FILE, MIRROR_POLL_MS, type MirrorTurn, type MirrorAction, type MirrorFile } from "./core/mirror.ts";
export {
  buildRecap,
  renderRecapText,
  renderRecapHtml,
  resolveRecapSettings,
  recapAddress,
  mailReport,
  RECAP_DAYS,
  RECAP_SETTINGS_VERSION,
  recapSubject,
  recapDue,
  runRecap,
  sendRecap,
  loadRecapState,
  saveRecapState,
  DEFAULT_RECAP,
  RECAP_GUARD_MS,
  type Recap,
  type RecapSettings,
  type RecapAccountRow,
  type RecapFailure,
  type RecapUpcoming,
  type RecapTurn,
  type RecapChannel,
  type RecapDay,
  type RecapPrev,
  type SendRecapResult,
} from "./core/recap.ts";
export {
  buildLinks,
  linksSubject,
  renderLinksText,
  renderLinksHtml,
  runLinks,
  loadLinksState,
  headline,
  DEFAULT_LINKS,
  LINKS_MAX_WINDOW_MS,
  type LinksSettings,
  type LinksReport,
  type LivePost,
} from "./core/links.ts";
export { runAfterPost, runAfterSchedule, runAfterCancel, runAfterDiscover, postedEvent, scheduledEvent, type HookOutcome } from "./plugins/hooks.ts";
export { renderMarkdown, renderInline, firstParagraph, slugify, escapeHtml } from "./util/markdown.ts";
export { loadMedia, loadAllMedia } from "./core/media.ts";
export { runDuePosts, startScheduler } from "./core/scheduler.ts";
export { startDaemon, runDaemonOnce, builtinJobs, createVaultGate, type DaemonJob, type DaemonOptions } from "./core/daemon.ts";
export {
  checkForUpdate,
  selfUpdate,
  assetFor,
  cpuHasAvx2,
  isNewer,
  daemonHint,
  type UpdateCheck,
  type UpdateResult,
  type UpdateOptions,
} from "./core/update.ts";
export {
  addSeeds,
  removeSeed,
  expandSeeds,
  rankCandidates,
  skipCandidate,
  followBudget,
  followNext,
  followOne,
  graphStatus,
  readGraph,
  clearGraph,
  graphPath,
  type SeedInput,
  type RankedCandidate,
  type ExpandResult,
  type GraphStatus,
  type Seed,
  type Candidate,
  type FollowRecord,
  followAllFollowing,
  followsListRef,
  type FollowAllOptions,
  type FollowAllResult,
} from "./core/graph.ts";
export {
  registerPlugin,
  loadPlugins,
  listPlugins,
  getPlugin,
  findPluginCommand,
  pluginTasks,
  seedProviders,
  resolvePluginEntry,
  pluginsDir,
  resetPlugins,
} from "./plugins/loader.ts";
export { pluginContext, type HostOptions } from "./plugins/context.ts";
export type {
  MynaPlugin,
  PluginContext,
  PluginCommand,
  DaemonTask,
  SeedProvider,
  LoadedPlugin,
  PostedEvent,
  FollowedEvent,
  DiscoveredEvent,
  PostedTarget,
  ScheduledEvent,
  CancelledEvent,
} from "./plugins/types.ts";

export { countChars, splitThread, appendHashtags, toHashtag, extractHashtags, truncateTo, deriveTitle, bodyUnderTitle } from "./util/text.ts";
export { configDir, configPath, stateDir, ensureStateDir } from "./util/paths.ts";
export { HttpError, request, getJson, postJson, postForm } from "./util/http.ts";
export { parseWhen, describeWhen, parseDuration } from "./util/when.ts";

export {
  draft,
  revise,
  infographicCopy,
  infographicHtml,
  listingCopy,
  writerAvailable,
  worthFallingBackFrom,
  hasOpenAI,
  FALLBACK_MODEL,
  type Draft,
  type InfographicCopy,
  type ListingCopy,
  type ListingCopyRequest,
} from "./ai/writer.ts";
export { fetchPage, type PageSummary } from "./ai/extract.ts";
export { readSiteFiles, looksLikeOpenProfile, looksLikeLlms, MAX_SITE_FILE, type SiteFiles } from "./ai/sitefiles.ts";
export {
  variations,
  projectCopy,
  suggestPlaces,
  parseVariations,
  resolveNetwork,
  briefBlock,
  NETWORK_ALIASES,
  TONES,
  type ProjectBrief,
  type VariationsRequest,
  type Variations,
  type ProjectCopy,
  type ProjectCopyRequest,
  type PlaceSuggestions,
  type NetworkShape,
} from "./ai/promote.ts";
export { renderInfographic, renderSvg, type InfographicStyle, type RenderOptions } from "./graphics/infographic.ts";
export { availableRasterizers } from "./graphics/raster.ts";

// OpenProfile.md and the reshare network.
export {
  parseOpenProfile,
  renderOpenProfile,
  parseTopics,
  topicKey,
  topicsMatch,
  networkFromUrl,
  accountUrlFor,
  parseRate,
  parseLimit,
  type OpenProfile,
  type ProfileAccount,
  type ProfileInput,
  type ProfileOperator,
  type ProfilePair,
  type ProfileSection,
  type ReshareTerms,
} from "./core/openprofile.ts";
export { profilePath, hasWrittenProfile, buildProfile, readProfile, currentProfile, writeProfile } from "./store/profile.ts";
export {
  scoreMatch,
  rankSharers,
  sharerFromProfile,
  hashtagsIn,
  ownTopics,
  requestFromPosted,
  runReshare,
  quoteText,
  type MatchRequest,
  type MatchSharer,
  type MatchResult,
  type RunReshareOptions,
  type ReshareTurn,
} from "./core/reshare.ts";
export * as reshare from "./store/reshare.ts";
export { resharePlugin, RESHARE_EVERY_MS } from "./plugins/reshare-plugin.ts";
export { DEFAULT_PROFILE, DEFAULT_RESHARE, type ProfileSettings, type ReshareSettings } from "./store/settings.ts";

// Follow-ups: replies and follow-backs for the people who engaged.
export {
  scanEngagement,
  sendFollowUps,
  classify,
  bodyOf,
  ourPost,
  templateReply,
  sentToday,
  type Drafter,
  type ScanOptions,
  type ScanResult,
  type SendOptions,
  type SendResult,
} from "./core/engage.ts";
export { readEngage, writeEngage, listFollowUps, updateFollowUp, clearEngage, followUpKey, type FollowUp, type FollowUpKind, type EngageFile } from "./store/engage.ts";
export { engagePlugin, ENGAGE_SCAN_EVERY_MS, ENGAGE_SEND_EVERY_MS } from "./plugins/engage-plugin.ts";
export { replyDraft, type ReplyRequest } from "./ai/writer.ts";
export { DEFAULT_ENGAGE, type EngageSettings } from "./store/settings.ts";
export { DEFAULT_AUTOPILOT, type AutopilotSettings } from "./store/settings.ts";

// The upvoter: finding other people posting about what we post about, and
// voting on it, sharing some of it, and once in a while replying with a link.
export {
  scanUpvotes,
  runUpvotes,
  actedToday,
  manualOnly,
  ourHandles,
  share,
  willing,
  type LinkDrafter,
  type UpvoteScanOptions,
  type UpvoteScanResult,
  type UpvoteRunOptions,
  type UpvoteRunResult,
} from "./core/upvote.ts";
export {
  topicIndex,
  queriesFor,
  scoreAgainst,
  bestLink,
  termsOf,
  termSet,
  type Topic,
  type TopicIndex,
  type TopicOptions,
  type OurPost,
  type Match,
} from "./core/topics.ts";
export {
  readUpvotes,
  writeUpvotes,
  listUpvotes,
  updateUpvote,
  clearUpvotes,
  recentlyActed,
  noteAuthor,
  authorKey,
  hasSeenPost,
  markSeenPost,
  type UpvoteItem,
  type UpvoteAction,
  type UpvoteStatus,
  type UpvoteFile,
} from "./store/upvote.ts";
export { upvotePlugin, UPVOTE_SCAN_EVERY_MS, UPVOTE_RUN_EVERY_MS } from "./plugins/upvote-plugin.ts";
export { linkDropDraft, type LinkDropRequest } from "./ai/writer.ts";
export { DEFAULT_UPVOTE, type UpvoteSettings } from "./store/settings.ts";

// Asks: people on Reddit asking for a site that does X, Y and Z; the ideas
// they add up to; reply cards a person pastes; and the stats on both.
export {
  scanAsks,
  classifyAsk,
  extractWants,
  titleWant,
  pacedFetch,
  askTerms,
  similarity,
  assignIdea,
  matchProduct,
  summarizeIdea,
  rankIdeas,
  flagIdeas,
  subsOf,
  readSub,
  archivePosts,
  tagLink,
  askTemplateReply,
  replyToAsk,
  syncReplies,
  setAskStatus,
  setIdea,
  mergeIdeas,
  refreshAskStats,
  replyTotals,
  type AskVerdict,
  type IdeaSummary,
  type Fetcher,
  type FeedPost,
  type AskScanOptions,
  type AskScanResult,
  type AskDrafter,
  type AskReplyOptions,
  type AskReplyResult,
  type AskStatsOptions,
  type AskStatsResult,
} from "./core/asks.ts";
export {
  readAsks,
  writeAsks,
  listAsks,
  listIdeas,
  listProducts,
  saveProduct,
  removeProduct,
  clearAsks,
  findIn,
  type Ask,
  type AskStatus,
  type AskStats,
  type AskProduct,
  type Idea,
  type IdeaStatus,
  type AsksFile,
} from "./store/asks.ts";
export { asksPlugin, ASKS_SCAN_EVERY_MS, ASKS_STATS_EVERY_MS } from "./plugins/asks-plugin.ts";
export * as asksApi from "./core/asks-api.ts";
export { askReplyDraft, askJudge, type AskReplyRequest, type AskJudgeInput, type AskJudgement } from "./ai/writer.ts";
export { DEFAULT_ASKS, type AsksSettings } from "./store/settings.ts";
export { PAIN_SCORE, byRank } from "./core/asks.ts";

// Pain phrases: the words people use when the problem hits them.
export {
  normalizePain,
  matchPain,
  cleanPhrases,
  templatePhrases,
  draftPainPhrases,
  editPainPhrases,
  painQueries,
  painOf,
  type PainQuery,
  type PhraseWriter,
} from "./core/pain.ts";
export { painPhrasesDraft, hubReplyDraft, type PainPhraseRequest, type HubReplyRequest } from "./ai/writer.ts";

// Hubs: the accounts a campaign's buyers follow and answer, and reply drafts under their posts.
export {
  READABLE as HUB_NETWORKS,
  importHubs,
  rankedHubs,
  removeHub,
  findHub,
  readHubPosts,
  scanHubs,
  listHubDrafts,
  editHubDraft,
  skipHubDraft,
  approveHubDraft,
  type HubInput,
  type HubPost,
  type HubFetcher,
  type HubDrafter,
  type HubScanOptions,
  type HubScanResult,
} from "./core/hubs.ts";
export { readHubs, writeHubs, hubKey, type Hub, type HubDraft, type HubDraftStatus, type HubsFile } from "./store/hubs.ts";
export * as hubsApi from "./core/hubs-api.ts";
export { DEFAULT_HUBS, type HubsSettings } from "./store/settings.ts";

// DIDs: proved at CoinPay, attached to accounts as owner or operator.
export { loginWithCoinPay, loginWithCoinPayCli, assignDid, unassignDid, didStatus, resolveDidTargets, didFromUserInfo, coinpayCliSessionPath, DEFAULT_DID_SERVER, type DidRole, type DidStatus, type DidLoginOptions } from "./core/did.ts";
export { didSession, saveDidSession, clearDidSession, requireDidSession, isDid, type DidSession } from "./store/did.ts";
export { DEFAULT_DID, type DidSettings } from "./store/settings.ts";
// AT Protocol servers: the probe, and the directory at mynaposter.com/listing/atproto.
export { probeAtproto, atprotoOrigin, type AtprotoProbe, type AtprotoKind } from "./core/atproto.ts";
export {
  createAccount as createAtprotoAccount,
  pushProfile as pushAtprotoProfile,
  profileRecordFrom as atprotoProfileRecord,
  handleFor as atprotoHandleFor,
  identityValue as profileIdentityValue,
  type SignupInput as AtprotoSignupInput,
  type SignupResult as AtprotoSignupResult,
  type PushResult as AtprotoPushResult,
} from "./core/atproto-account.ts";
export * as atproto from "./store/atproto.ts";

// Hand-offs: the steps only a person can do, as cards here and at mynaposter.com/handoff/<id>.
export * as handoffs from "./store/handoffs.ts";
export { normaliseHandoff, type Handoff, type HandoffInput, type CloudHandoff } from "./store/handoffs.ts";

// Webhooks: endpoints on myna cloud, and the relay that reports this machine's posts and sends to them.
export * as webhooks from "./store/webhooks.ts";
export { webhooksPlugin } from "./plugins/webhooks-plugin.ts";
export { WEBHOOK_EVENTS, type WebhookEndpoint, type WebhookDelivery, type RelayEvent } from "./store/webhooks.ts";

// Outreach: SMTP servers, texts through Telnyx, contacts and lists.
export { sendSmtp, buildMime, dotStuff, addressOf, SmtpError, type SmtpServer, type SmtpMessage, type SmtpResult, type SmtpOptions, type SmtpSecurity } from "./core/smtp.ts";
export { sendSms, e164, TELNYX_MESSAGES_URL, type SmsConfig, type SmsResult } from "./core/sms.ts";
export { readContacts, writeContacts, upsertContact, removeContact, optOut, optIn, addToList, removeFromList, recipients, contactId, type Contact, type ContactsFile } from "./store/contacts.ts";
export { readOutreach, writeOutreach, saveSmtpServer, removeSmtpServer, smtpServer, saveSms, smsConfig, recordSent, outreachSentToday, saveMailProvider, removeMailProvider, mailProviderSecret, type SmsSetup, type SentRecord, type OutreachFile } from "./store/outreach.ts";
// Mail providers: one sendMail over SMTP, Resend, Mailgun, Mandrill, SendGrid, Postmark, SES, Brevo, SparkPost, Mailjet, SMTP2GO and myna cloud.
export {
  MAIL_PROVIDER_TYPES,
  sendMail,
  sendEach,
  resolveSender,
  emailQueueStartupProblems,
  providerSender,
  listMailProviders,
  defaultProviderId,
  selectedDefaultProviderId,
  smtpProvider,
  mynaCloudProvider,
  parseAddress,
  retryableStatus,
  signV4,
  type MailMessage,
  type MailResult,
  type MailSender,
  type MailKind,
  type MailProviderConfig,
  type MailProviderType,
} from "./core/mail/index.ts";
export { importFromAgenticjobs, type ImportOptions, type ImportResult } from "./core/contacts-import.ts";
export { DEFAULT_OUTREACH, type OutreachSettings, DEFAULT_FOOTER_LINKS, DEFAULT_NEWSLETTER, DEFAULT_CTAS, type NewsletterSettings, type NewsletterCta } from "./store/settings.ts";
export { quotedPrintable } from "./core/smtp.ts";
// Newsletters: issues to a contacts list, a per-recipient ledger, one-click unsubscribe.
export {
  readNewsletters,
  writeNewsletters,
  getNewsletter,
  requireNewsletter,
  createNewsletter,
  editNewsletter,
  removeNewsletter,
  tokenFor,
  contactForToken,
  deliveriesFor,
  tally,
  type Newsletter,
  type NewsletterStatus,
  type NewsletterInput,
  type NewsletterPatch,
  type Delivery,
  type DeliveryState,
  type NewslettersFile,
  type PublishedCopy,
} from "./store/newsletters.ts";
export {
  publishNewsletter,
  publishDueNewsletters,
  publishTargets,
  webBody,
  type PublishOptions,
  type PublishResult,
} from "./core/newsletter-publish.ts";
export {
  composeNewsletter,
  sendNewsletter,
  runDueNewsletters,
  syncUnsubscribes,
  ensureInbox,
  linkMaker,
  subscribe,
  unsubscribe,
  subscribers,
  parseSubscribers,
  readSubscriberFile,
  addressFor,
  type NewsletterComposeOptions,
  type SendNewsletterOptions,
  type SendNewsletterReport,
  type SubscriberInput,
  type SubscribeResult,
  type SyncResult,
  // crawlproof tracking, A/B variants, stats
  newsletterTracking,
  connectTracking,
  productOf,
  reasonLine,
  type TrackingConnection,
  TRACKING_SECRETS,
  TRACKING_ID,
  trackingBase,
  signTracking,
  openPixelUrl,
  clickUrl,
  trackedUnsubscribeUrl,
  fetchTrackingEvents,
  syncTrackingUnsubscribes,
  syncAllUnsubscribes,
  unsubscribePullError,
  type AllSyncResult,
  buildVariants,
  variantIndex,
  variantsFor,
  newsletterStats,
  fetchNewsletterStats,
  type Tracking,
  type TrackingEvent,
  type TrackingIds,
  type TrackingSyncResult,
  type Variant,
  type VariantStats,
  type NewsletterStats,
} from "./core/newsletter.ts";
// One send per issue at a time, and how far a send is (myna newsletter blast / status).
export {
  acquireSendLock,
  releaseSendLock,
  updateSendLock,
  readSendLock,
  liveSendLock,
  lockIsLive,
  pidAlive,
  sendLockPath,
  sendLogPath,
  SendLockedError,
  type SendLock,
} from "./core/newsletter-lock.ts";
export {
  sendProgress,
  sendRate,
  formatDuration,
  tailLines,
  cleanSubscriberCsv,
  RATE_WINDOW_MS,
  type SendProgress,
  type VariantProgress,
  type CleanResult,
} from "./core/newsletter-blast.ts";

// The brand: one Markdown file everything that writes reads first.
export {
  brandPath,
  brandPrompt,
  writerContext,
  hasBrand,
  learnBrand,
  loadBrand,
  parseBrand,
  renderBrand,
  saveBrand,
  EMPTY_BRAND,
  type Brand,
  type LearnOptions,
  type LearnResult,
  type Pillar,
} from "./core/brand.ts";
// The brain: the team's knowledge/ and skills/ as Markdown in a git repo.
export {
  brainPrompt,
  planBrainPrompt,
  knowledgeFiles,
  linkBrain,
  unlinkBrain,
  pullBrain,
  pushBrain,
  brainStatus,
  brainDaemonTurn,
  initBrain,
  listBrainFiles,
  brainRoot,
  brainSettings,
  isGitUrl,
  BRAIN_PROMPT_CAP,
  BRAIN_PRIORITY,
  type BrainSettings,
  type BrainStatus,
  type BrainPromptPlan,
  type KnowledgeFile,
  type PullResult,
  type PushResult,
  type InitBrainResult,
} from "./core/brain.ts";
export { brainCloneDir } from "./util/paths.ts";
// Plan items: a subject and an angle on a date, before the copy exists.
export {
  addPlanItems,
  clearOpenPlan,
  getPlanItem,
  listPlan,
  openPlan,
  pendingPlan,
  planHasAngle,
  removePlanItem,
  updatePlanItem,
  type PlanItem,
  type PlanSource,
  type PlanStatus,
} from "./store/plan.ts";
export {
  draftPlanItem,
  generatePlan,
  isoDay,
  queuePlanItem,
  type GenerateOptions,
  type GenerateResult,
  type QueuePlanResult,
} from "./core/plan.ts";
// Atomize: one long source becomes many dated angles.
export { atomize, type AtomizeOptions, type AtomizeResult } from "./core/atomize.ts";
// Autopilot: gap-fill to a cadence, never inside the hold window.
export {
  cadence,
  runAutopilot,
  type AutopilotOptions,
  type AutopilotTurn,
  type Cadence,
} from "./core/autopilot.ts";
