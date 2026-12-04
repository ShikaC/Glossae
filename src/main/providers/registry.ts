import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  ProviderTestResult,
} from '@core/ports/index'
import type { ModelProfile } from '@core/routing/index'
import { AnthropicMessagesProvider } from './anthropic'
import type { ProviderHttpOptions } from './http'
import { OpenAiCompatibleProvider } from './openai'

/**
 * 组合模型适配器：按 profile.protocol 自动分流到 OpenAI 兼容或 Anthropic Messages 实现。
 */
export class CompositeProviderAdapter implements ProviderPort {
  private readonly openai: OpenAiCompatibleProvider
  private readonly anthropic: AnthropicMessagesProvider

  constructor(config: {
    getApiKey: (profileId: string) => string | null
    httpOptions?: ProviderHttpOptions
  }) {
    this.openai = new OpenAiCompatibleProvider(config)
    this.anthropic = new AnthropicMessagesProvider(config)
  }

  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta> {
    return this.select(request.profile).stream(request, signal)
  }

  listModels(profile: ModelProfile, apiKeyOverride?: string): Promise<string[]> {
    return this.select(profile).listModels(profile, apiKeyOverride)
  }

  test(profile: ModelProfile): Promise<ProviderTestResult> {
    return this.select(profile).test(profile)
  }

  private select(profile: ModelProfile): ProviderPort {
    return profile.protocol === 'anthropic' ? this.anthropic : this.openai
  }
}
