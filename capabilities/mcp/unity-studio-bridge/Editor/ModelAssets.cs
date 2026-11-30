using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEngine;

namespace PlayableStudio.Editor
{
    internal static class ModelAssets
    {
        const string Folder = "Assets/PlayableStudioModels";
        internal static string Digest(byte[] bytes)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        internal static bool HasModel(JToken item) => item["modelUrl"]?.Type == JTokenType.String;

        internal static void ValidateBinding(JToken item)
        {
            var url = item["modelUrl"];
            var version = item["assetVersion"];
            if (url?.Type == JTokenType.Null && version?.Type == JTokenType.Null) return;
            if (!HasModel(item) || !Regex.IsMatch((string)url, @"\A/files/[a-f0-9]{64}\z") ||
                version?.Type != JTokenType.String || string.IsNullOrWhiteSpace((string)version))
                throw new ArgumentException("模型引用与资产版本不匹配。");
        }

        internal static string PathFor(string url) => Folder + "/" + url.Substring(7) + ".glb";

        internal static void ValidateBytes(byte[] bytes, string hash)
        {
            if (bytes.Length < 20 || bytes.Length > 32 * 1024 * 1024 ||
                Encoding.ASCII.GetString(bytes, 0, 4) != "glTF" || BitConverter.ToUInt32(bytes, 4) != 2 ||
                BitConverter.ToUInt32(bytes, 8) != bytes.Length || BitConverter.ToUInt32(bytes, 16) != 0x4e4f534a ||
                Digest(bytes) != hash)
                throw new ArgumentException("GLB 内容与模型引用不符。");
            uint length = BitConverter.ToUInt32(bytes, 12);
            if (length > bytes.Length - 20) throw new ArgumentException("GLB JSON 数据不完整。");
            var header = JObject.Parse(Encoding.UTF8.GetString(bytes, 20, (int)length));
            foreach (var property in header.Descendants().OfType<JProperty>().Where(p => p.Name == "uri"))
                if (property.Value.Type != JTokenType.String ||
                    !((string)property.Value).StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("GLB 必须内嵌使用的资源。");
        }

        internal static Dictionary<string, GameObject> Prepare(IEnumerable<JToken> items, JObject models)
        {
            var urls = new HashSet<string>(items.Where(HasModel).Select(i => (string)i["modelUrl"]));
            if (models.Properties().Any(p => !urls.Contains(p.Name)))
                throw new ArgumentException("包含未引用的模型。");
            var result = new Dictionary<string, GameObject>();
            foreach (string url in urls)
            {
                if (models[url]?.Type != JTokenType.String) throw new ArgumentException("缺少 GLB 文件。");
                byte[] bytes = Convert.FromBase64String((string)models[url]);
                string hash = url.Substring(7);
                ValidateBytes(bytes, hash);
                string path = PathFor(url);
                if (!AssetDatabase.IsValidFolder(Folder))
                    AssetDatabase.CreateFolder("Assets", "PlayableStudioModels");
                if (File.Exists(path))
                {
                    if (Digest(File.ReadAllBytes(path)) != hash) throw new SceneConflict("已导入的 GLB 被修改。");
                }
                else
                {
                    // Move only a complete file into Assets, including when import fails halfway.
                    string staging = FileUtil.GetUniqueTempPathInProject();
                    try { File.WriteAllBytes(staging, bytes); File.Move(staging, path); }
                    finally { if (File.Exists(staging)) File.Delete(staging); }
                }
                var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(path);
                if (!prefab)
                {
                    AssetDatabase.ImportAsset(path, ImportAssetOptions.ForceSynchronousImport);
                    prefab = AssetDatabase.LoadAssetAtPath<GameObject>(path);
                }
                if (!prefab) throw new InvalidOperationException("Unity 未导入 GLB 的场景预制体，请查看 glTFast 导入日志。");
                var renderers = MeshRenderers(prefab);
                if (renderers.Length == 0 || renderers.Any(r => !MeshOf(r) || r.sharedMaterials.Length == 0 ||
                        r.sharedMaterials.Any(m => !m || !m.shader || !m.shader.isSupported)))
                    throw new InvalidOperationException("导入模型缺少网格或当前渲染管线可用的材质。");
                result.Add(url, prefab);
            }
            return result;
        }

        internal static Renderer[] MeshRenderers(GameObject model) =>
            model.GetComponentsInChildren<Renderer>(true).Where(r => r is MeshRenderer || r is SkinnedMeshRenderer).ToArray();
        internal static Mesh MeshOf(Renderer r) =>
            r is SkinnedMeshRenderer skinned ? skinned.sharedMesh : r.GetComponent<MeshFilter>()?.sharedMesh;
    }

    internal sealed class SceneConflict : InvalidOperationException
    {
        internal SceneConflict(string reason) : base(reason) { }
    }
}
