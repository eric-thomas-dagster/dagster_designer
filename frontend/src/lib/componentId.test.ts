import { describe, it, expect } from 'vitest';
import { extractComponentId, idFromWords, learnComponentIds } from './componentId';
import IRREGULAR from './componentIds.json';
import { componentIdFromType } from './ingestionSources';
import { defaultAssetName } from './ingestionWizardFlow';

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

  it('knows every part whose id is not in its class name', () => {
    const all = Object.entries(IRREGULAR);
    expect(all.length).toBeGreaterThan(200);
    expect(all.filter(([cls, id]) => extractComponentId(`dagster_community_components.${cls}`) !== id)).toEqual([]);
    expect(all.filter(([cls, id]) => idFromWords(cls) === id)).toEqual([]);
    expect(extractComponentId('dagster_community_components.S3ResourceComponent')).toBe('aws_s3_resource');
  });

  it('learns a part newer than Designer from the library, and nothing about other packages', () => {
    const type = 'dagster_community_components.BrandNewDBComponent';
    expect(extractComponentId(type)).toBe('brand_new_db');
    learnComponentIds([{ id: 'brandnewdb', component_type: type }, { id: 'dbt', component_type: 'dagster_dbt.DbtProjectComponent' }, { id: 'no_type' }]);
    learnComponentIds(undefined);
    expect(extractComponentId(type)).toBe('brandnewdb');
    expect(extractComponentId('dagster_dbt.DbtProjectComponent')).toBe('dagster_dbt.DbtProjectComponent');
  });

  it('gives Add data the same id, and a name to start from', () => {
    expect(componentIdFromType('dagster_community_components.HubSpotIngestionComponent')).toBe('hubspot_ingestion');
    expect(defaultAssetName('dagster_community_components.HubSpotIngestionComponent')).toBe('hubspot');
  });
});
