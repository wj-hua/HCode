// 桌面模型选择器共用渠道分组和选项值。选择与保存由普通会话、GWorkLoop 各自负责。
import { modelConfig, type ApiChannel } from "@hcode/shared/apiChannels";

/** 模型 ID 可以含斜线，按完整的渠道和模型标识匹配，不拆分末段。 */
export function hasApiModel(channels: ApiChannel[], selection: string) {
  return channels.some(channel => channel.models.some(id => channel.id + "/" + id === selection));
}

/** 保留渠道名、渠道 ID 和用户自定义的模型名称。 */
export function ApiModelOptions({ channels }: { channels: ApiChannel[] }) {
  return channels.map(channel => (
    <optgroup key={channel.id} label={channel.name + " · " + channel.id}>
      {channel.models.map(id => (
        <option key={id} value={channel.id + "/" + id}>
          {channel.name} · {modelConfig(channel, id).name}
        </option>
      ))}
    </optgroup>
  ));
}
