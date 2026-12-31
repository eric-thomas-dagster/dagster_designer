// A component_type string is the fully-qualified Python class path
// (e.g. "stellantis_financial_services.components.ocr_extractor.component.OcrExtractorComponent"),
// not the short manifest id ("ocr_extractor") -- confirmed live: that's
// what install-via-cli returns (parsed straight from the written
// defs.yaml's `type:` field) for both a template_only install and a
// real saved instance, and it's what ends up on a saved
// ComponentInstance.component_type too. Family-membership checks
// (AGENTIC_PIPELINE_FAMILY, DOCUMENT_EXTRACTOR_FAMILY, ...) are all
// keyed by the short id, so they need this extracted first --
// comparing a short id against the raw component_type directly never
// matches anything real.
//
// Steps installed "as a package" (the default) have no id in their type at all: `dagster_community_components.
// OcrExtractorComponent`. Those used to pass through unchanged, so no guided screen ever recognised one.
const PACKAGE = 'dagster_community_components.';
// Class names whose words don't split where their id's do.
const IRREGULAR: Record<string, string> = { AutoMLAsset: 'automl_asset', MLflowModelInference: 'mlflow_model_inference', LiteLLMAgent: 'litellm_agent', OpenAIAgent: 'openai_agent', AgentResultToDataFrame: 'agent_result_to_dataframe', MSTeamsMessageSend: 'msteams_message_send', OpenApiToolServer: 'openapi_tool_server',
  FilesystemMonitorSensor: 'filesystem_monitor', KafkaMonitorSensor: 'kafka_monitor', SQSMonitorSensor: 'sqs_monitor', PubSubMonitorSensor: 'pubsub_monitor', RabbitMQMonitorSensor: 'rabbitmq_monitor', ServiceBusMonitorSensor: 'servicebus_monitor' };

export function extractComponentId(componentType: string): string {
  const parts = componentType.split('.');
  const idx = parts.indexOf('components');
  if (idx >= 0 && idx + 1 < parts.length) return parts[idx + 1];
  if (componentType.startsWith(PACKAGE)) {
    const cls = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '');
    return IRREGULAR[cls] ?? cls.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  }
  // Already a short id, or a shape we don't recognize -- pass through
  // rather than guess further.
  return componentType;
}
