//! 验证桌面与链原语的CC58前缀一致。

use crate::constants::EXPECTED_CC58_PREFIX;
use crate::constants::CC58_PREFIX;

#[test]
fn cc58_prefix_values_consistent() {
    assert_eq!(CC58_PREFIX as u64, EXPECTED_CC58_PREFIX);
}

#[test]
fn cc58_prefix_is_2027() {
    assert_eq!(CC58_PREFIX, 2027);
}
