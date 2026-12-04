import { fileURLToPath } from 'node:url';
import { assertActiveCore } from './active_core.mjs';
import { inspectStartupRecovery } from '../recovery/run_recovery.mjs';
import { activeMigrationWorkspace } from '../recovery/workspace_migration_selection.mjs';
import { ZoteroRatingSync, createRatingBackend } from './zotero_rating_sync.mjs';
import { ControlRunService } from './control_run_service.mjs';
import { ControlAutomationService } from './control_automation_service.mjs';
import path from 'node:path';
import { FeedbackService } from './control_feedback_service.mjs';
import { ConfigService } from './control_config_service.mjs';
import { RuleSuggestionService } from './control_rule_suggestion_service.mjs';
import { SecretService } from './control_credentials_service.mjs';
import { copyEnvironment } from './credential_registry.mjs';
import { ResearchEvaluationService } from './research_evaluation_service.mjs';
import { ReviewQueryService } from './control_review_query_service.mjs';
import { buildRuntimeConfig } from './runtime_config.mjs';
import { ControlScheduleStatusService } from './control_schedule_status_service.mjs';
import { NotificationChannelService } from './control_notification_service.mjs';
import { SetupService } from './control_setup_service.mjs';
import { DoctorService } from './control_doctor_service.mjs';
import { SupportBundleService } from './control_support_bundle_service.mjs';

export function createControlServices({ root, reviewRoot, env = process.env, llmClient = null, notificationTransport, qqTransport, channelTransports, context = buildRuntimeConfig({ cwd: root, env, argv: [] }) } = {}) {
  reviewRoot ||= context.reviewRoot;
  if (context.layout && context.layout !== 'dev') root = context.userDataRoot;
  env = copyEnvironment(context.env || env, { PAPERECHO_APPLICATION_CONFIG: context.configPath || path.join(root, 'config', 'paperecho.config.json') });
  const secrets = new SecretService({ root, env });
  const research = new ResearchEvaluationService({ root, reviewRoot, env, llmClient, redact: text => secrets.redact(text) });
  const rules = new RuleSuggestionService({ reviewRoot, root, env, configPath: context.configPath });
  const config = new ConfigService({ root, env, configPath: context.configPath, runtimeMode: context.mode, canonicalOnly: true });
  const migratedWorkspace = context.layout === 'installed' && activeMigrationWorkspace(context.userDataRoot);
  const recoveryBlocked = migratedWorkspace ? async () => {
    const status = await inspectStartupRecovery({ runRoot: context.runRoot, researchRoot: context.researchRoot,
      dataRoots: [context.projectRoot, reviewRoot] });
    return status.blocking;
  } : undefined;
  const feedback = new FeedbackService({
    reviewRoot,
    ruleDecision: (input) => rules.decideWithReceipt(input),
    researchEvaluation: input => research.submit(input),
  });
  const zoteroSync = ['desktop','web'].includes(context.mode) && !['radar', 'daily_radar'].includes(env.PAPERECHO_RUN_PROFILE)
    ? new ZoteroRatingSync({ reviewRoot, backend:context.mode === 'desktop' ? 'cli' : 'web_api',
      recoveryBlocked,
      authorize: () => assertActiveCore(context, env, fileURLToPath(new URL('../../../', import.meta.url))),
      libraryId:context.mode === 'web' ? `user:${env.ZOTERO_USER_ID || ''}` : undefined,
      backendFactory: async kind => {
      if (kind !== { desktop:'cli', web:'web_api' }[context.mode]) throw new Error('ZOTERO_LIBRARY_UNVERIFIED');
      const owner = await config.readOwnerOrTemplate('paperecho.config.json');
      const active = ['desktop','web','local'].filter(mode => owner.value?.[mode]?.enabled === true);
      if (!owner.present || active.length && (active.length !== 1 || !active.includes(context.mode))) throw new Error('ZOTERO_LIBRARY_UNVERIFIED');
      if (kind === 'cli') return createRatingBackend(context.mode, env);
      const userId = owner.value?.web?.userId;
      if (!userId || String(userId) !== String(env.ZOTERO_USER_ID)) throw new Error('ZOTERO_LIBRARY_UNVERIFIED');
      return secrets.withCredential('ZOTERO_API_KEY', key => createRatingBackend(context.mode, env, key));
    } }) : null;
  const review = new ReviewQueryService({ root, reviewRoot, feedback, rules, context, config, zoteroRatingApplicable:Boolean(zoteroSync) });
  const migrationScheduleStatus = async () => ({ state: 'unknown', code: 'SCHEDULER_MIGRATION_REVIEW_REQUIRED' });
  const automation = migratedWorkspace
    ? { status: migrationScheduleStatus, reconcile: migrationScheduleStatus, changed: migrationScheduleStatus }
    : new ControlAutomationService({ config, context, env });
  config.afterSave = updates => automation.changed(updates);
  const schedule = new ControlScheduleStatusService({ context: { ...context, reviewRoot }, config });
  const notifications = new NotificationChannelService({ config, secrets, review, context, env, recoveryBlocked, transport: notificationTransport, qqTransport, channelTransports });
  const setup = new SetupService({ config, context, env });
  const doctor = new DoctorService({ config, secrets, research, review, context, env });
  const supportBundle = new SupportBundleService({ doctor, secrets, context, env });
  const manualRun = new ControlRunService({ config, doctor, review, context, env });
  return { manualRun, feedback, zoteroSync, config, rules, secrets, review, schedule, automation, notifications, research, setup, doctor, supportBundle };
}
