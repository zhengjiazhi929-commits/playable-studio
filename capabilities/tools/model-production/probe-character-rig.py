"""Measure motion of evaluated mesh vertices after posing a weighted bone."""
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix


def points(mesh, indices):
    evaluated = mesh.evaluated_get(bpy.context.evaluated_depsgraph_get())
    return [evaluated.data.vertices[index].co.copy() for index in indices]


def probe():
    for mesh in bpy.context.scene.objects:
        if mesh.type != "MESH":
            continue
        rig = mesh.find_armature()
        if rig is None:
            continue
        # A playing source action would overwrite our diagnostic pose.
        rig.animation_data_clear()
        for bone in rig.pose.bones:
            bone.matrix_basis = Matrix.Identity(4)
        bpy.context.view_layer.update()
        bones = {}
        for group in mesh.vertex_groups:
            bone = rig.pose.bones.get(group.name)
            if bone:
                bones[group.index] = bone
        samples = {}
        for vertex in mesh.data.vertices:
            for group in vertex.groups:
                if group.group in bones and group.weight > 0.01:
                    indices = samples.setdefault(group.group, [])
                    if len(indices) < 64:
                        indices.append(vertex.index)
        # Prefer a weighted limb to the root so a rigid root does not mask a useful
        # joint probe. Bone names need not be English or follow an avatar template.
        order = sorted(samples, key=lambda key: (bones[key].parent is not None, len(samples[key])), reverse=True)
        for key in order[:16]:
            bone = bones[key]
            indices = samples[key]
            before = points(mesh, indices)
            bone.matrix_basis = Matrix.Rotation(math.radians(20), 4, "X") @ Matrix.Rotation(math.radians(12), 4, "Z")
            bpy.context.view_layer.update()
            after = points(mesh, indices)
            delta = [(a - b).length for a, b in zip(before, after)]
            threshold = max(max((p.length for p in before), default=0) * 1e-7, 1e-9)
            bone.matrix_basis = Matrix.Identity(4)
            bpy.context.view_layer.update()
            moved = sum(distance > threshold for distance in delta)
            if moved:
                return {"status": "verified", "bone": bone.name, "mesh": mesh.name,
                        "sampledVertices": len(indices), "movedVertices": moved, "maxDisplacement": max(delta)}
    return {"status": "inconclusive"}


model_path, result_path = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=model_path)
Path(result_path).write_text(json.dumps(probe(), ensure_ascii=False), encoding="utf-8")
