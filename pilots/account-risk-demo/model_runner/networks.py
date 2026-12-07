"""Two-layer networks with a shared seven-feature input and one output logit."""
import torch
from torch import nn
from torch_geometric.nn import GCNConv, SAGEConv


class DirectedSAGELayer(nn.Module):
    def __init__(self, input_dim, output_dim):
        super().__init__()
        self.root = nn.Linear(input_dim, output_dim)
        self.incoming = SAGEConv(input_dim, output_dim, root_weight=False, bias=False)
        self.outgoing = SAGEConv(
            input_dim, output_dim, root_weight=False, bias=False, flow='target_to_source',
        )

    def forward(self, x, edge_index):
        return self.root(x) + self.incoming(x, edge_index) + self.outgoing(x, edge_index)


class AccountNetwork(nn.Module):
    def __init__(self, kind, hidden=32, dropout=0.2, input_dim=7):
        super().__init__()
        self.kind = kind
        self.dropout = nn.Dropout(dropout)
        if kind == 'sage':
            self.first = DirectedSAGELayer(input_dim, hidden)
            self.second = DirectedSAGELayer(hidden, 1)
        elif kind == 'gcn':
            self.first = GCNConv(input_dim, hidden)
            self.second = GCNConv(hidden, 1)
        elif kind == 'mlp':
            self.first = nn.Linear(input_dim, hidden)
            self.second = nn.Linear(hidden, 1)
        else:
            raise ValueError(f'Unknown model: {kind}')

    def forward(self, x, edge_index, edge_weight):
        if self.kind == 'sage':
            h = self.dropout(torch.relu(self.first(x, edge_index)))
            return self.second(h, edge_index).squeeze(-1)
        if self.kind == 'gcn':
            h = self.dropout(torch.relu(self.first(x, edge_index, edge_weight)))
            return self.second(h, edge_index, edge_weight).squeeze(-1)
        h = self.dropout(torch.relu(self.first(x)))
        return self.second(h).squeeze(-1)
