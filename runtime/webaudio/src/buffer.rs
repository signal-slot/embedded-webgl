// The samples of an AudioBuffer as the nodes use them.  They never change:
// a node that plays a buffer shares it with the page's thread.

pub struct BufferData {
    pub sample_rate: f64,
    /// The frames of each channel.
    pub length: usize,
    pub channels: Vec<Vec<f32>>,
}

impl BufferData {
    pub fn bytes(&self) -> usize {
        self.length * self.channels.len() * 4
    }
}
