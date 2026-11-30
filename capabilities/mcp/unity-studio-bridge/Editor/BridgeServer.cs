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
        static McpEndpoint endpoint;

        static BridgeServer()
        {
            AssemblyReloadEvents.beforeAssemblyReload += Stop;
            EditorApplication.quitting += Stop;
        }

        [MenuItem(Menu + "Start Unity Bridge")]
        internal static void Start()
        {
            if (endpoint != null) return;
            string value = Environment.GetEnvironmentVariable("STUDIO_UNITY_BRIDGE_PORT") ?? "4397";
            if (!int.TryParse(value, out int port) || port < 1 || port > 65535)
                throw new ArgumentException("STUDIO_UNITY_BRIDGE_PORT 不是有效端口。");
            string key = Environment.GetEnvironmentVariable("STUDIO_UNITY_MCP_KEY");
            if (string.IsNullOrEmpty(key)) key = Environment.GetEnvironmentVariable("STUDIO_ENGINE_MCP_KEY");
            var context = SynchronizationContext.Current ?? throw new InvalidOperationException("Unity 主线程未就绪。");
            endpoint = new McpEndpoint(port, key, context, SceneTools.Names, SceneTools.Invoke);
            Debug.Log("Playable Studio Unity MCP http://127.0.0.1:" + port + "/mcp");
        }

        [MenuItem(Menu + "Stop Unity Bridge")]
        internal static void Stop()
        {
            endpoint?.Dispose();
            endpoint = null;
        }

        [MenuItem(Menu + "Start Unity Bridge", true)] static bool CanStart() => endpoint == null;
        [MenuItem(Menu + "Stop Unity Bridge", true)] static bool CanStop() => endpoint != null;

    }
}
