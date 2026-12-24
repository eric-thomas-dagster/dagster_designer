import { describe, it, expect } from 'vitest';
import { extractComponentId } from './componentId';

describe('extractComponentId', () => {
  it.each([
    ['my_project.components.ocr_extractor.component.OcrExtractorComponent', 'ocr_extractor'],
    ['dagster_community_components.OcrExtractorComponent', 'ocr_extractor'],
    ['dagster_community_components.ContextEngineeringPipelineComponent', 'context_engineering_pipeline'],
    ['dagster_community_components.RAGPipelineComponent', 'rag_pipeline'],
    ['dagster_community_components.AutoMLAssetComponent', 'automl_asset'],
    ['dagster_community_components.MLflowModelInferenceComponent', 'mlflow_model_inference'],
    ['rag_pipeline', 'rag_pipeline'],
    ['dagster_dbt.DbtProjectComponent', 'dagster_dbt.DbtProjectComponent'],
  ])('%s -> %s', (type, id) => expect(extractComponentId(type)).toBe(id));
});
