using System;
using System.Threading;
using UnityEditor;
using UnityEngine;

namespace PlayableStudio.Editor
{
    [InitializeOnLoad]
    internal static class BridgeServer
    {
        const string Menu = "Tools/Playable Studio/";
        const string PausedKey = "PlayableStudio.SceneBridge.Paused";
        static McpEndpoint endpoint;

        static BridgeServer()
        {
            if (Application.isBatchMode || AssetDatabase.IsAssetImportWorkerProcess()) return;
            AssemblyReloadEvents.beforeAssemblyReload += CloseListener;
            EditorApplication.quitting += CloseListener;
            EditorApplication.delayCall += StartUnlessPaused;
        }

        static void StartUnlessPaused()
        {
            if (!SessionState.GetBool(PausedKey, false)) Start();
        }

        [MenuItem(Menu + "Start Unity Bridge")]
        internal static void Start()
        {
            if (endpoint != null) return;
            SessionState.SetBool(PausedKey, false);
            string value = Environment.GetEnvironmentVariable("STUDIO_UNITY_BRIDGE_PORT") ?? "4397";
            try
            {
                if (!int.TryParse(value, out int port) || port < 1 || port > 65535)
                    throw new ArgumentException("STUDIO_UNITY_BRIDGE_PORT 不是有效端口。");
                string key = Environment.GetEnvironmentVariable("STUDIO_UNITY_MCP_KEY");
                if (string.IsNullOrEmpty(key)) key = Environment.GetEnvironmentVariable("STUDIO_ENGINE_MCP_KEY");
                var context = SynchronizationContext.Current ?? throw new InvalidOperationException("Unity 主线程未就绪。");
                endpoint = new McpEndpoint(port, key, context, SceneTools.Names, SceneTools.Invoke);
                Debug.Log("Playable Studio Unity MCP http://127.0.0.1:" + port + "/mcp");
            }
            catch (Exception e)
            {
                Debug.LogWarning("Playable Studio 工程地编桥启动失败：" + e.Message +
                    " 如端口被其他工程占用，可先在该工程停止桥接，再用 Tools → Playable Studio → Start Unity Bridge 重试。");
            }
        }

        [MenuItem(Menu + "Stop Unity Bridge")]
        internal static void Stop()
        {
            SessionState.SetBool(PausedKey, true);
            CloseListener();
        }

        static void CloseListener()
        {
            EditorApplication.delayCall -= StartUnlessPaused;
            endpoint?.Dispose();
            endpoint = null;
        }

        [MenuItem(Menu + "Start Unity Bridge", true)] static bool CanStart() => endpoint == null;
        [MenuItem(Menu + "Stop Unity Bridge", true)] static bool CanStop() => endpoint != null;

    }
}
