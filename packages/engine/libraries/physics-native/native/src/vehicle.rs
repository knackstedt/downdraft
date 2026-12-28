use crate::world::PhysicsWorld;
use rapier3d::control::{DynamicRayCastVehicleController, WheelTuning};
use rapier3d::prelude::*;

// ── dd_vehicle_add_wheel descriptor layout ─────────────────────────────
// f: [conn xyz, dir xyz, axle xyz, restLength, radius, maxTravel,
//     stiffness, compression, damping, maxForce, frictionSlip, sideFriction]
// Optional tuning fields use NaN as "keep Rapier default".
pub const WHEEL_F32_LEN: usize = 18;

fn vec3(f: &[f32], o: usize) -> Vector {
    Vector::new(f[o], f[o + 1], f[o + 2])
}

pub fn create(
    realm: &mut PhysicsWorld,
    vehicle_id: i32,
    body_id: i32,
    up_axis: i32,
    forward_axis: i32,
) -> i32 {
    let Some(&chassis) = realm.body_map.get(&body_id) else {
        return -1;
    };
    let mut controller = DynamicRayCastVehicleController::new(chassis);
    if (0..=2).contains(&up_axis) {
        controller.index_up_axis = up_axis as usize;
    }
    if (0..=2).contains(&forward_axis) {
        controller.index_forward_axis = forward_axis as usize;
    }
    realm.vehicle_map.insert(vehicle_id, controller);
    0
}

pub fn destroy(realm: &mut PhysicsWorld, vehicle_id: i32) -> i32 {
    realm.vehicle_map.remove(&vehicle_id);
    0
}

/// # Safety
/// `f` must point to WHEEL_F32_LEN f32s.
pub unsafe fn add_wheel(
    realm: &mut PhysicsWorld,
    vehicle_id: i32,
    wheel_index: i32,
    f_ptr: *const f32,
) -> i32 {
    let f = std::slice::from_raw_parts(f_ptr, WHEEL_F32_LEN);
    let Some(vehicle) = realm.vehicle_map.get_mut(&vehicle_id) else {
        return -1;
    };
    if wheel_index as usize != vehicle.wheels().len() {
        return -2;
    }
    let default = WheelTuning::default();
    let tuning = WheelTuning {
        max_suspension_travel: if f[11].is_finite() {
            f[11]
        } else {
            default.max_suspension_travel
        },
        suspension_stiffness: if f[12].is_finite() {
            f[12]
        } else {
            default.suspension_stiffness
        },
        suspension_compression: if f[13].is_finite() {
            f[13]
        } else {
            default.suspension_compression
        },
        suspension_damping: if f[14].is_finite() {
            f[14]
        } else {
            default.suspension_damping
        },
        max_suspension_force: if f[15].is_finite() {
            f[15]
        } else {
            default.max_suspension_force
        },
        friction_slip: if f[16].is_finite() {
            f[16]
        } else {
            default.friction_slip
        },
        side_friction_stiffness: if f[17].is_finite() {
            f[17]
        } else {
            default.side_friction_stiffness
        },
    };
    vehicle.add_wheel(vec3(f, 0), vec3(f, 3), vec3(f, 6), f[9], f[10], &tuning);
    0
}

pub fn set_wheel_input(
    realm: &mut PhysicsWorld,
    vehicle_id: i32,
    wheel_index: i32,
    engine: f32,
    brake: f32,
    steering: f32,
    friction_slip: f32,
    side_friction: f32,
) -> i32 {
    let Some(vehicle) = realm.vehicle_map.get_mut(&vehicle_id) else {
        return -1;
    };
    let Some(wheel) = vehicle.wheels_mut().get_mut(wheel_index as usize) else {
        return -2;
    };
    if engine.is_finite() {
        wheel.engine_force = engine;
    }
    if brake.is_finite() {
        wheel.brake = brake;
    }
    if steering.is_finite() {
        wheel.steering = steering;
    }
    if friction_slip.is_finite() {
        wheel.friction_slip = friction_slip;
    }
    if side_friction.is_finite() {
        wheel.side_friction_stiffness = side_friction;
    }
    0
}

pub fn update(realm: &mut PhysicsWorld, vehicle_id: i32, dt: f32) -> i32 {
    let Some(vehicle) = realm.vehicle_map.get_mut(&vehicle_id) else {
        return -1;
    };
    // Match Rapier's vehicle tests/upstream usage: wheel rays ignore dynamic
    // bodies and the chassis itself. Static/kinematic ground remains drivable.
    let filter = QueryFilter::exclude_dynamic().exclude_rigid_body(vehicle.chassis);
    let queries = realm.broadphase.as_query_pipeline_mut(
        realm.narrowphase.query_dispatcher(),
        &mut realm.bodies,
        &mut realm.colliders,
        filter,
    );
    vehicle.update_vehicle(dt.max(0.0), queries);
    0
}

pub fn speed(realm: &PhysicsWorld, vehicle_id: i32) -> f32 {
    realm
        .vehicle_map
        .get(&vehicle_id)
        .map(|v| v.current_vehicle_speed)
        .unwrap_or(0.0)
}

/// out_f layout: [inContact, rotation, forwardImpulse, sideImpulse,
/// suspensionForce, suspensionLength, contact xyz, normal xyz]
/// out_i layout: [groundBodyId]
///
/// # Safety
/// `out_f` must point to ≥12 f32s and `out_i` to ≥1 i32.
pub unsafe fn wheel_state(
    realm: &PhysicsWorld,
    vehicle_id: i32,
    wheel_index: i32,
    out_f: *mut f32,
    out_i: *mut i32,
) -> i32 {
    let f = std::slice::from_raw_parts_mut(out_f, 12);
    let i = std::slice::from_raw_parts_mut(out_i, 1);
    f.fill(0.0);
    i[0] = -1;
    let Some(vehicle) = realm.vehicle_map.get(&vehicle_id) else {
        return -1;
    };
    let Some(wheel) = vehicle.wheels().get(wheel_index as usize) else {
        return -2;
    };
    let info = wheel.raycast_info();
    f[0] = info.is_in_contact as i32 as f32;
    f[1] = wheel.rotation;
    f[2] = wheel.forward_impulse;
    f[3] = wheel.side_impulse;
    f[4] = wheel.wheel_suspension_force;
    f[5] = info.suspension_length;
    f[6] = info.contact_point_ws.x;
    f[7] = info.contact_point_ws.y;
    f[8] = info.contact_point_ws.z;
    f[9] = info.contact_normal_ws.x;
    f[10] = info.contact_normal_ws.y;
    f[11] = info.contact_normal_ws.z;
    if let Some(ground) = info.ground_object {
        i[0] = realm
            .colliders
            .get(ground)
            .and_then(|c| c.parent())
            .and_then(|h| realm.body_id_by_handle.get(&h).copied())
            .unwrap_or(-1);
    }
    0
}
