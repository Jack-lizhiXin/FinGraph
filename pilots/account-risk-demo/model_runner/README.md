# 新图评分运行器

这是可选的本地模型执行模块。浏览已保存网页结果无需安装这些依赖；为新上传的账户图评分，需要独立 Python 环境和 `requirements.txt` 中的库。

```text
python -m pip install -r model_runner/requirements.txt
python model_runner/run.py --check-environment
python model_runner/run.py --input-dir /path/to/import --assets-dir model_assets --mode predict --families logistic,random_forest,extra_trees,structural_rules,mlp,gcn,sage --output-dir /path/to/new-output
```

输出目录必须不存在。Windows 与 macOS 使用同一模块；将 `python` 换成对应环境的解释器。环境检查最后一行是 JSON，含 `available`、版本、错误和模型资源是否存在。

输入为规范化的 `accounts.csv`、`transactions.csv`、`labels.csv`、`manifest.json`，可带 `features.csv`。特征会从交易重新计算并与提供值逐一核对；账户 ID 必须唯一，交易端点必须存在。标签 `-1` 明确表示未知，`2` 才表示受害人。场景中的归集账户、收款方等结构角色不作为监督真值。

输出固定为 `results.json`、`predictions.csv`、`protocol.json` 和 `progress.json`。复用原固定标准化参数及主种子模型，在独立新图上推理，不改变原图，不重新选择参数或阈值。未知标签保持未知，不报告 AP/AUC；即使提供部分标注，单次评分也不会自动变成独立测试评价。

`augmentation` 和 `new_dataset` 在无监督标签时返回 `blocked_missing_labels`；有标签时返回 `blocked_training_protocol_required`。本版没有悄悄启动训练或据场景角色造标签。训练增强还需要独立标注、固定的来源/场景隔离和验证协议，另行实现后才能用于比较。

模型资源是本项目已验证的可信检查点，按 manifest SHA-256 校验后加载，不接受上传的模型二进制。原神经网络代码的副本在 `networks.py`，与原代码哈希相同。

## 数值核验范围

打包前在 Windows、PyTorch 2.10.0 + PyG 2.8.1 环境对原 11,087 户逐一重载核验。四个基础模型分数精确一致；三种神经模型存在不超过 5.97e-8 的末位差异。GCN 有 3,291 个原图账户恰在固定阈值附近，判定因该差异发生变化；其余模型判定相同。完整结果为 `model_assets/reference_verification.json`。

这说明当前环境不能称为原 Linux / PyTorch 2.5.1 环境的逐位复现，尤其不能用新版重载结果覆盖原历史实验成绩。网页历史成绩仍读取原保存预测；新增数据评分记录实际解释器和库版本，并明确原阈值跨数据域可能失配。其它机器的运行差异应另行核验。
