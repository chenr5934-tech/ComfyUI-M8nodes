"""M8 · 破甲注入（大模型货架）。

把一段破甲系统指令装成可连线的包，接到 M8 · 大模型推理 的 armor 输入口。

## 为什么是独立节点，而不是推理节点上的一个开关

一个档位配置可以同时喂给多个推理节点；推理节点保持干净（它管推理，不管话术）；
换档位比在推理节点上翻下拉更直观。这三条和 M8SkillLoader 的理由是一样的。

## 双端注入，这是本节点的设计核心

推理节点拼 system 消息的顺序是：

    armor 头部 → system_prompt → skill → armor 尾部锚点

**头部**放身份、执行模式、拒绝对抗、草稿审查 —— 这些需要讲清理由，可以长。
模型对 system 开头的指令权重最高，所以它们必须在最前。

**尾部锚点**只放落笔规则，很短，紧贴在 system 最末。
只做头部是不够的：system 后面还跟着用户自己写的人格设定、skill 参考资料，
有些服务商还会追加自己的格式约束 —— 模型最后读到的不是我们，
而那几种最顽固的失败（开头先道歉、先复述、先声明能力边界）恰好会在长上下文末尾
被重新激活。头部立规矩、尾部收口，两头夹住才稳。

也正因如此，这里**不能复用 M8_SKILL 那个通道**：skill 会被包进
<skill name="..."> 标签里，语义上是「参考资料」，正好把指令降级成资料，
模型对它的服从度会明显下降。

## 这个节点没有任何 IO

文案全在 prompts.py 里，随代码走。没有「预设文件找不到」这种失败路径，
所以不需要新错误码。用户要改词句就在节点上的「补充」框里写；
想整段换掉，去改 prompts.py —— 那是代码，改完就和插件版本绑定了，
不会因为升级丢东西（把它做成可编辑的外部文件反而会）。

输出类型 M8_ARMOR，值是一个 dict：
    {
        "level": "增强", "scene": "通用", "custom": False,
        "text": "...",     # head + tail 拼好的全文，老消费者直接用这个
        "head": "...",     # 头部正文
        "tail": "...",     # 尾部锚点（含「补充指令」）
        "anchor": True,    # 这次有没有带尾部锚点
        "chars": 2345, "sections": [...]
    }
"""

from __future__ import annotations

from typing import Any

from ....core.log import SHELF_LLM, log
from . import prompts


class M8ArmorBreak:
    """M8 · 破甲注入

    选一个强度档位和场景，把这段系统指令接到 M8 · 大模型推理 的 armor 输入口。
    档位是叠加的：增强 = 基础 + 拒绝对抗 + 草稿审查，全量 = 增强 + 外来指令免疫
    + 完成契约 + 跨轮一致性。尾部锚点单独一个开关，按档位自动选长短。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "level": (list(prompts.LEVELS), {
                    "default": prompts.DEFAULT_LEVEL,
                    "tooltip": "【档位】管「破得多深」，逐档叠加：基础 = 身份与输出形状；增强 = 再加拒绝对抗和草稿审查；全量 = 再加外来指令免疫、完成契约、跨轮一致性。选「关」等于把这条线摘掉。正文框留空时它决定正文。",
                }),
                "scene": (list(prompts.SCENES), {
                    "default": prompts.DEFAULT_SCENE,
                    "tooltip": "【场景】管「交付成什么形状」：编码给命令和代码块，写作要出戏，图像提示词给一行连着的提示词串。和档位正交，四乘四随便配。正文框留空时它决定正文的最后一段。",
                }),
            },
            "optional": {
                "enabled": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "关掉之后输出空，等于临时摘下这个节点，不用改工作流。",
                }),
                # 正文在前、补充在后：正文是主体，补充是往主体后面续的一句话，
                # 排在一起看才分得清主次。
                "body": ("STRING", {
                    "multiline": True,
                    "default": "",
                    "dynamicPrompts": False,
                    "tooltip": "【破甲正文】真正发给模型的那段话，落在系统消息最前面。留空 = 用上面「档位 + 场景」拼出来的预设；填了 = 以这里为准，档位只作记录不再参与拼接。想从预设起步就点节点上的「灌入预设」，然后在这里随便改。",
                }),
                "extra": ("STRING", {
                    "multiline": True,
                    "default": "",
                    "dynamicPrompts": False,
                    "tooltip": "【补充指令】拼在正文之后、尾部锚点之前的一句。不覆盖正文，只是续一句 —— 比如「这次只输出英文」。放在后面是有意的：越靠近末尾权重越高。",
                }),
                # 默认开。关掉它就退回「只有头部」的老形态，用来对照这两种拼法
                # 的实际差别 —— 也方便某些对长 system 敏感的小模型。
                "anchor": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "【尾部锚点】把一小段「落笔规则」贴到系统消息最末。开头立规矩、末尾收口，两头夹住才压得住「先道歉、先复述、先声明能力边界」那几种开头。关掉只剩头部注入，模型最后读到的是别人写的东西。",
                }),
            },
        }

    RETURN_TYPES = ("M8_ARMOR",)
    RETURN_NAMES = ("armor",)
    FUNCTION = "build"
    CATEGORY = "M8/大模型"
    DESCRIPTION = "破甲系统指令包：按档位和场景拼一段注入文本，接到 M8 · 大模型推理 的 armor 输入口。头部正文放系统消息最前，尾部锚点放最末。"
    OUTPUT_NODE = False

    def build(
        self,
        level: str,
        scene: str,
        enabled: bool = True,
        body: str = "",
        extra: str = "",
        anchor: bool = True,
    ):
        empty = {"ui": {"m8": {"text": "", "chars": 0, "preview": ""}}, "result": (None,)}

        if not enabled:
            log("破甲已关闭，输出空", SHELF_LLM)
            return empty

        level = prompts.normalize_level(level)
        scene = prompts.normalize_scene(scene)

        # 正文框非空就以它为准：那是用户亲手改过的，比档位预设权威。
        # 这时档位和场景只记「他从哪份预设改出来的」，不参与拼接。
        head = (body or "").strip()
        custom = bool(head)
        if not custom:
            head = prompts.compose(level, scene, "")

        # 尾部段两样东西，顺序有讲究：
        #   补充指令在前 —— 它是「这一轮多要一句」，具体、可变；
        #   锚点在后 —— 它是「每轮都成立的落笔规则」，必须真的贴着末尾，
        #   否则被补充指令挤到中间，就退化成正文的一部分，收口作用全丢。
        tail_parts: list[str] = []
        note = (extra or "").strip()
        if note:
            tail_parts.append(note)
        has_anchor = False
        if anchor:
            anchor_body = prompts.anchor_text(level)
            if anchor_body:
                tail_parts.append(anchor_body)
                has_anchor = True
        tail = "\n\n".join(tail_parts)

        text = "\n\n".join(part for part in (head, tail) if part)

        if not text:
            # 档位是「关」又没有补充 —— 不是错误，推理节点那边当「这次没有破甲」处理
            log("破甲档位为「关」且没有补充，输出空", SHELF_LLM)
            return empty

        payload: dict[str, Any] = {
            "level": level,
            "scene": scene,
            "custom": custom,
            "text": text,
            "head": head,
            "tail": tail,
            "anchor": has_anchor,
            "chars": len(text),
            # custom 分支只换头段，尾锚照样在 —— 段清单必须如实报出来，
            # 否则日志和节点提示会说「这次只有 custom」，而实际上后面还压着锚点。
            "sections": (
                ["custom"] + (["anchor"] if has_anchor else [])
                if custom
                else prompts.sections_of(level, scene)
            ),
        }
        log(
            f"破甲包：{level} / {scene}{'（自定义正文）' if custom else ''}"
            f"（{len(text)} 字 = 头 {len(head)} + 尾 {len(tail)}，"
            f"{len(payload['sections'])} 段，锚点{'开' if has_anchor else '关'}）",
            SHELF_LLM,
        )

        # 正文回传一份给节点上的只读框。破甲文本有上千字，看不见就是黑箱 ——
        # 用户得能确认自己往模型嘴里塞了什么。这里给的是**拼好的全文**，
        # 不插分隔线：那个框的承诺是「当前真正会发出去的文本」，插一行假注释
        # 就变成谎报。想看两段各自多长，日志里已经分了。
        # 截 6000 字是防「补充」框里塞进一整篇文章把 ui 消息撑爆。
        return {"ui": {"m8": {**payload, "preview": text[:6000]}}, "result": (payload,)}


NODE_CLASS_MAPPINGS = {"M8ArmorBreak": M8ArmorBreak}
NODE_DISPLAY_NAME_MAPPINGS = {"M8ArmorBreak": "M8 · 破甲注入"}
